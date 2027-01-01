package agentrun

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// startLimit covers a load balancer waking a stopped worker.
	startLimit = 30 * time.Second
	dialLimit  = 5 * time.Second
	// killGrace is how long a worker may say nothing after a kill before the
	// connection is cut, which ends Pi from the other side. A worker that is
	// still sending, such as a last conversation, is left to finish.
	killGrace = 5 * time.Second
	// maxQueuedOutput bounds output the core has not read yet.
	maxQueuedOutput = 64 << 20
)

// Remote runs Pi on workers that share one address. The address may be a load
// balancer, or a name that resolves to every worker.
type Remote struct {
	base   *url.URL
	token  string
	lookup func(ctx context.Context, host string) ([]string, error)
	roots  *x509.CertPool // nil trusts what the system trusts
}

// NewRemote checks the address and token without contacting a worker.
func NewRemote(address, token string) (*Remote, error) {
	base, err := url.Parse(address)
	if err != nil || (base.Scheme != "http" && base.Scheme != "https") || base.Hostname() == "" || strings.Trim(base.Path, "/") != "" {
		return nil, fmt.Errorf("agent worker address %q must look like http://host:port", address)
	}
	if token == "" {
		return nil, errors.New("agent workers need a shared token")
	}
	return &Remote{base: base, token: token, lookup: net.DefaultResolver.LookupHost}, nil
}

// Start tries the workers in random order until one has room. Each gets
// dialLimit to answer, so that one that hangs leaves time for the others. The
// last may use all the time left: it can be a load balancer waking a worker.
func (r *Remote) Start(ctx context.Context, spec Spec) (Process, error) {
	ctx, cancel := context.WithTimeout(ctx, startLimit)
	defer cancel()
	hosts, err := r.lookup(ctx, r.base.Hostname())
	if err != nil {
		return nil, fmt.Errorf("find agent workers: %w", err)
	}
	rand.Shuffle(len(hosts), func(i, j int) { hosts[i], hosts[j] = hosts[j], hosts[i] })
	var failures []error
	busy := false
	for i, host := range hosts {
		attempt, cancel := ctx, context.CancelFunc(func() {})
		if i < len(hosts)-1 {
			attempt, cancel = context.WithTimeout(ctx, dialLimit)
		}
		link, err := r.connect(attempt, host)
		cancel()
		if err == nil {
			return start(ctx, link, spec)
		}
		busy = busy || errors.Is(err, ErrBusy)
		failures = append(failures, err)
	}
	if busy {
		return nil, ErrBusy
	}
	return nil, fmt.Errorf("reach an agent worker: %w", errors.Join(failures...))
}

func (r *Remote) connect(ctx context.Context, host string) (*wire, error) {
	port := r.base.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[r.base.Scheme]
	}
	dialer := &net.Dialer{Timeout: dialLimit}
	conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, err
	}
	connected := false
	raw := conn // conn may become a TLS connection while ctx ends
	stop := context.AfterFunc(ctx, func() { _ = raw.Close() })
	defer func() {
		// A stop that comes too late means ctx already closed the connection.
		if !stop() || !connected {
			_ = raw.Close()
		}
	}()
	if r.base.Scheme == "https" {
		conn = tls.Client(conn, &tls.Config{ServerName: r.base.Hostname(), RootCAs: r.roots, MinVersion: tls.VersionTLS12})
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, r.base.JoinPath(sessionPath).String(), nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Authorization", "Bearer "+r.token)
	request.Header.Set("Connection", "Upgrade")
	request.Header.Set("Upgrade", upgradeName)
	if err := request.Write(conn); err != nil {
		return nil, err
	}
	reader := bufio.NewReader(conn)
	response, err := http.ReadResponse(reader, request)
	if err != nil {
		return nil, err
	}
	switch response.StatusCode {
	case http.StatusSwitchingProtocols:
		connected = true
		return newWire(conn, reader), nil
	case http.StatusServiceUnavailable:
		return nil, ErrBusy
	default:
		return nil, fmt.Errorf("agent worker answered %s", response.Status)
	}
}

// start hands the session over and waits for Pi to be running.
func start(ctx context.Context, link *wire, spec Spec) (Process, error) {
	stop := context.AfterFunc(ctx, link.close)
	err := func() error {
		if spec.History != "" {
			if err := link.send(frameHistory, []byte(spec.History)); err != nil {
				return err
			}
		}
		if err := link.sendJSON(frameStart, spec); err != nil {
			return err
		}
		kind, payload, err := link.receive()
		switch {
		case err != nil:
			return err
		case kind == frameFailed:
			return errors.New(string(payload))
		case kind != frameStarted:
			return errors.New("unexpected answer from the agent worker")
		}
		return nil
	}()
	if !stop() && err == nil {
		err = ctx.Err()
	}
	if err != nil {
		link.close()
		return nil, fmt.Errorf("start pi on a worker: %w", err)
	}
	p := &remoteProcess{
		link: link, output: newOutputQueue(), exited: make(chan struct{}), draining: make(chan struct{}),
		writes: newExchange[writeResult](), histories: newExchange[historyReply](),
	}
	go p.receive()
	return p, nil
}

// exchange pairs requests with their answers, one at a time. An answer to a
// request that gave up waiting is dropped.
type exchange[T any] struct {
	turn    sync.Mutex
	id      uint64 // guarded by turn
	answers chan answer[T]
}

type answer[T any] struct {
	id    uint64
	value T
}

func newExchange[T any]() *exchange[T] { return &exchange[T]{answers: make(chan answer[T], 1)} }

func (e *exchange[T]) ask(ctx context.Context, link *wire, send func(id uint64) error) (T, error) {
	e.turn.Lock()
	defer e.turn.Unlock()
	var none T
	e.id++
	if err := send(e.id); err != nil {
		return none, err
	}
	for {
		select {
		case got := <-e.answers:
			if got.id == e.id {
				return got.value, nil
			}
		case <-link.closed:
			return none, ErrLost
		case <-ctx.Done():
			return none, ctx.Err()
		}
	}
}

// answer is called only by the receiving goroutine, and never blocks it.
func (e *exchange[T]) answer(id uint64, value T) {
	select {
	case <-e.answers:
	default:
	}
	e.answers <- answer[T]{id, value}
}

// outputQueue holds Pi's output until the core reads it. Receiving must never
// wait for that reader, which may itself be waiting for a write to be answered.
type outputQueue struct {
	mu     sync.Mutex
	ready  *sync.Cond
	data   []byte
	closed bool
}

func newOutputQueue() *outputQueue {
	q := &outputQueue{}
	q.ready = sync.NewCond(&q.mu)
	return q
}

// add reports whether the output fitted.
func (q *outputQueue) add(b []byte) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.data)+len(b) > maxQueuedOutput {
		return false
	}
	q.data = append(q.data, b...)
	q.ready.Signal()
	return true
}

func (q *outputQueue) close() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.closed = true
	q.ready.Broadcast()
}

func (q *outputQueue) Read(b []byte) (int, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for len(q.data) == 0 {
		if q.closed {
			return 0, io.EOF
		}
		q.ready.Wait()
	}
	n := copy(b, q.data)
	if q.data = q.data[n:]; len(q.data) == 0 {
		q.data = nil // return the memory a burst needed
	}
	return n, nil
}

type historyReply struct {
	history string
	err     error
}

type remoteProcess struct {
	link      *wire
	output    *outputQueue
	exited    chan struct{}
	lost      bool // set before exited closes
	draining  chan struct{}
	killing   sync.Once
	stopped   atomic.Bool
	writes    *exchange[writeResult]
	histories *exchange[historyReply]
}

// receive runs until the connection ends. The process counts as exited then,
// whatever the worker managed to say, because the worker kills Pi with it.
func (p *remoteProcess) receive() {
	exit := sync.OnceFunc(func() {
		p.stopped.Store(true)
		close(p.exited)
	})
	defer func() {
		select {
		case <-p.exited:
		default:
			p.lost = true
		}
		exit()
		p.output.close()
	}()
	defer p.link.close()
	drain := sync.OnceFunc(func() { close(p.draining) })
	for {
		kind, payload, err := p.link.receive()
		if err != nil {
			if !p.stopped.Load() {
				slog.Warn("agent worker connection ended", slog.String("err", err.Error()))
			}
			return
		}
		switch kind {
		case frameStdout:
			if !p.output.add(payload) {
				slog.Warn("agent output outran the core; ending the session")
				return
			}
		case frameWritten:
			var result writeResult
			if json.Unmarshal(payload, &result) != nil {
				return
			}
			p.writes.answer(result.ID, result)
		case frameDraining:
			drain()
		case frameExited:
			exit()
		case frameOutputEnded:
			p.output.close()
		case frameHistoryReply:
			if len(payload) < 9 {
				return
			}
			var reply historyReply
			if payload[8] == 0 {
				reply.history = string(payload[9:])
			} else {
				reply.err = errors.New(string(payload[9:]))
			}
			p.histories.answer(binary.BigEndian.Uint64(payload), reply)
		default:
			return
		}
	}
}

func (p *remoteProcess) Stdin() io.WriteCloser     { return remoteInput{p} }
func (p *remoteProcess) Stdout() io.Reader         { return p.output }
func (p *remoteProcess) Draining() <-chan struct{} { return p.draining }

func (p *remoteProcess) Wait() error {
	<-p.exited
	if p.lost {
		return ErrLost
	}
	return nil
}

type remoteInput struct{ process *remoteProcess }

// Write returns once Pi's input has accepted the bytes. It reports zero bytes
// only when none arrived. When the connection ends first nobody knows, so it
// claims them all along with the error.
func (i remoteInput) Write(b []byte) (int, error) {
	if i.process.stopped.Load() {
		return 0, io.ErrClosedPipe
	}
	link := i.process.link
	result, err := i.process.writes.ask(context.Background(), link, func(id uint64) error {
		return link.send(frameStdin, append(binary.BigEndian.AppendUint64(make([]byte, 0, 8+len(b)), id), b...))
	})
	if errors.Is(err, ErrTooLarge) {
		return 0, err
	}
	if err != nil {
		return len(b), err
	}
	if result.Error != "" {
		return result.Written, errors.New(result.Error)
	}
	return result.Written, nil
}

func (i remoteInput) Close() error {
	i.process.stopped.Store(true)
	return nil
}

func (p *remoteProcess) WriteFile(name string, content []byte) error {
	return p.link.sendJSON(frameFile, fileChange{Name: name, Content: content})
}

func (p *remoteProcess) RemoveFile(name string) error {
	return p.link.sendJSON(frameFile, fileChange{Name: name, Remove: true})
}

func (p *remoteProcess) History(ctx context.Context, size int64) (string, error) {
	reply, err := p.histories.ask(ctx, p.link, func(id uint64) error {
		return p.link.sendJSON(frameReadHistory, historyRequest{ID: id, Size: size})
	})
	if err != nil {
		return "", err
	}
	return reply.history, reply.err
}

func (p *remoteProcess) Kill() {
	p.stopped.Store(true)
	p.killing.Do(func() {
		go p.cutWhenSilent(time.Now())
		go func() { _ = p.link.send(frameKill, nil) }()
	})
}

// cutWhenSilent closes the connection if the worker neither confirms the exit
// nor sends anything else for killGrace. It works while a send is blocked.
func (p *remoteProcess) cutWhenSilent(killed time.Time) {
	ticker := time.NewTicker(killGrace / 5)
	defer ticker.Stop()
	for {
		select {
		case <-p.exited:
			return
		case <-ticker.C:
			heard := time.Unix(0, p.link.received.Load())
			if time.Since(killed) > killGrace && time.Since(heard) > killGrace {
				p.link.close()
				return
			}
		}
	}
}

// Release ends the connection, and with it the worker's copy of the session.
func (p *remoteProcess) Release() error {
	p.link.close()
	return nil
}
