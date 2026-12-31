package agentrun

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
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
	// killGrace is how long a worker has to confirm a kill before the
	// connection is cut, which ends Pi from the other side.
	killGrace = 5 * time.Second
)

// Remote runs Pi on workers that share one address. The address may be a load
// balancer, or a name that resolves to every worker.
type Remote struct {
	base   *url.URL
	token  string
	lookup func(ctx context.Context, host string) ([]string, error)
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

// Start tries the workers in random order until one has room.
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
	for _, host := range hosts {
		link, err := r.connect(ctx, host)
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
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer func() {
		// A stop that comes too late means ctx already closed the connection.
		if !stop() || !connected {
			_ = conn.Close()
		}
	}()
	if r.base.Scheme == "https" {
		conn = tls.Client(conn, &tls.Config{ServerName: r.base.Hostname(), MinVersion: tls.VersionTLS12})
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
	output, feed := io.Pipe()
	p := &remoteProcess{
		link: link, output: output,
		exited: make(chan struct{}), draining: make(chan struct{}), replies: make(chan historyReply, 1),
	}
	go p.receive(feed)
	return p, nil
}

type historyReply struct {
	id      uint64
	history string
	err     error
}

type remoteProcess struct {
	link     *wire
	output   io.Reader
	exited   chan struct{}
	draining chan struct{}
	killing  sync.Once
	stopped  atomic.Bool

	reading   sync.Mutex // one history request at a time
	requestID uint64     // guarded by reading
	replies   chan historyReply
}

// receive runs until the connection ends. The process counts as exited then,
// whatever the worker managed to say, because the worker kills Pi with it.
func (p *remoteProcess) receive(output *io.PipeWriter) {
	exit := sync.OnceFunc(func() {
		p.stopped.Store(true)
		_ = output.Close()
		close(p.exited)
	})
	defer exit()
	defer p.link.close()
	drain := sync.OnceFunc(func() { close(p.draining) })
	for {
		kind, payload, err := p.link.receive()
		if err != nil {
			return
		}
		switch kind {
		case frameStdout:
			_, _ = output.Write(payload)
		case frameDraining:
			drain()
		case frameExited:
			exit()
		case frameHistoryReply:
			if len(payload) < 9 {
				return
			}
			reply := historyReply{id: binary.BigEndian.Uint64(payload)}
			if payload[8] == 0 {
				reply.history = string(payload[9:])
			} else {
				reply.err = errors.New(string(payload[9:]))
			}
			// An unread reply belongs to a request that gave up. Replace it.
			select {
			case <-p.replies:
			default:
			}
			p.replies <- reply
		default:
			return
		}
	}
}

func (p *remoteProcess) Stdin() io.WriteCloser     { return remoteInput{p} }
func (p *remoteProcess) Stdout() io.Reader         { return p.output }
func (p *remoteProcess) Draining() <-chan struct{} { return p.draining }
func (p *remoteProcess) Wait()                     { <-p.exited }

type remoteInput struct{ process *remoteProcess }

// Write reports zero bytes only when nothing was sent. After a failed send
// some may have arrived, so it claims the whole write along with the error.
func (i remoteInput) Write(b []byte) (int, error) {
	if i.process.stopped.Load() {
		return 0, io.ErrClosedPipe
	}
	return len(b), i.process.link.send(frameStdin, b)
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
	p.reading.Lock()
	defer p.reading.Unlock()
	p.requestID++
	if err := p.link.sendJSON(frameReadHistory, historyRequest{ID: p.requestID, Size: size}); err != nil {
		return "", err
	}
	for {
		select {
		case reply := <-p.replies:
			if reply.id == p.requestID {
				return reply.history, reply.err
			}
		case <-p.link.closed:
			return "", errors.New("the agent worker connection ended")
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
}

func (p *remoteProcess) Kill() {
	p.stopped.Store(true)
	p.killing.Do(func() {
		go func() {
			// Cuts the connection even while another send is blocked on it.
			cut := time.AfterFunc(killGrace, p.link.close)
			defer cut.Stop()
			_ = p.link.send(frameKill, nil)
			<-p.exited
		}()
	})
}

// Release ends the connection, and with it the worker's copy of the session.
func (p *remoteProcess) Release() error {
	p.link.close()
	return nil
}
