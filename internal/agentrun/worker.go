package agentrun

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	// maxQueuedInput is how many writes may wait on a Pi that has stopped
	// reading. Queueing keeps the connection responsive to a kill. The core
	// sends one at a time.
	maxQueuedInput = 16
	// maxHistoryReads bounds the memory held by conversations being sent, each
	// of which can reach MaxHistoryBytes.
	maxHistoryReads = 2
)

// Worker serves sessions to a core over HTTP. It keeps nothing between them.
type Worker struct {
	runner   Runner
	token    string
	slots    chan struct{}  // one per running Pi
	reads    chan struct{}  // one per conversation being sent
	sessions sync.WaitGroup // one per connection, which can outlive its Pi

	mu       sync.Mutex
	draining chan struct{}
	drained  bool
	ending   chan struct{} // closed when draining runs out of time
}

// NewWorker serves at most maxSessions at once to callers presenting token.
func NewWorker(runner Runner, token string, maxSessions int) *Worker {
	return &Worker{runner: runner, token: token, slots: make(chan struct{}, maxSessions), reads: make(chan struct{}, maxHistoryReads), draining: make(chan struct{}), ending: make(chan struct{})}
}

// Drain refuses new sessions, asks the core to end the running ones when they
// pause, and waits for that. It ends any still running when ctx does. Call it
// once, last.
func (w *Worker) Drain(ctx context.Context) {
	w.mu.Lock()
	w.drained = true
	close(w.draining)
	w.mu.Unlock()
	done := make(chan struct{})
	go func() { w.sessions.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
		close(w.ending)
		<-done
	}
}

// admit takes a slot, or returns nil when the worker is full or draining. The
// caller marks w.sessions done when the connection ends.
func (w *Worker) admit() (freeSlot func()) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.drained {
		return nil
	}
	select {
	case w.slots <- struct{}{}:
		w.sessions.Add(1)
		return sync.OnceFunc(func() { <-w.slots })
	default:
		return nil
	}
}

func (w *Worker) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case healthPath:
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.drained {
			http.Error(rw, "draining", http.StatusServiceUnavailable)
		}
	case sessionPath:
		w.serveSession(rw, r)
	default:
		http.NotFound(rw, r)
	}
}

func (w *Worker) serveSession(rw http.ResponseWriter, r *http.Request) {
	token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if w.token == "" || subtle.ConstantTimeCompare([]byte(token), []byte(w.token)) != 1 {
		http.Error(rw, "unauthorized", http.StatusUnauthorized)
		return
	}
	if r.Header.Get("Upgrade") != upgradeName {
		http.Error(rw, "this worker speaks "+upgradeName, http.StatusUpgradeRequired)
		return
	}
	freeSlot := w.admit()
	if freeSlot == nil {
		http.Error(rw, "at capacity", http.StatusServiceUnavailable)
		return
	}
	defer w.sessions.Done()
	defer freeSlot()
	conn, buffered, err := http.NewResponseController(rw).Hijack()
	if err != nil {
		http.Error(rw, "upgrade unavailable", http.StatusInternalServerError)
		return
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(silenceLimit))
	if _, err := io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: "+upgradeName+"\r\n\r\n"); err != nil {
		return
	}
	link := newWire(conn, bufio.NewReader(buffered.Reader))
	defer link.close()
	go func() {
		select {
		case <-w.ending:
			link.close()
		case <-link.closed:
		}
	}()
	if err := w.run(link, freeSlot); err != nil && !errors.Is(err, io.EOF) {
		slog.Warn("agent session connection ended", slog.String("err", err.Error()))
	}
}

// run serves one session until its connection ends. It frees the slot as soon
// as Pi has exited, before saying so, because the core may start another then.
func (w *Worker) run(link *wire, freeSlot func()) error {
	late := time.AfterFunc(startLimit, link.close)
	spec, err := receiveSpec(link)
	late.Stop()
	if err != nil {
		return err
	}
	process, err := w.runner.Start(context.Background(), spec)
	if err != nil {
		slog.Error("agent session did not start", slog.String("session_id", spec.SessionID), slog.String("err", err.Error()))
		return link.send(frameFailed, []byte(err.Error()))
	}
	slog.Info("agent session started", slog.String("session_id", spec.SessionID))

	finished := make(chan struct{})
	input := make(chan []byte, maxQueuedInput)
	var replies sync.WaitGroup
	defer func() {
		process.Kill()
		close(input)
		link.close()
		<-finished
		replies.Wait()
		if err := process.Release(); err != nil {
			slog.Warn("remove session directory", slog.String("session_id", spec.SessionID), slog.String("err", err.Error()))
		}
		slog.Info("agent session ended", slog.String("session_id", spec.SessionID))
	}()

	started := link.send(frameStarted, nil)
	go forwardOutput(link, process, finished, freeSlot)
	if started != nil {
		return started
	}
	go func() {
		for request := range input {
			result := writeResult{ID: binary.BigEndian.Uint64(request)}
			written, err := process.Stdin().Write(request[8:])
			result.Written = written
			if err != nil {
				result.Error = err.Error()
			}
			_ = link.sendJSON(frameWritten, result)
		}
	}()
	go func() {
		select {
		case <-w.draining:
			_ = link.send(frameDraining, nil)
		case <-finished:
		}
	}()

	for {
		kind, payload, err := link.receive()
		if err != nil {
			return err
		}
		switch kind {
		case frameStdin:
			if len(payload) < 8 {
				return errors.New("malformed input from the core")
			}
			select {
			case input <- payload:
			default:
				return errors.New("pi stopped reading its input")
			}
		case frameFile:
			err = changeFile(process, payload)
		case frameReadHistory:
			var request historyRequest
			if err = json.Unmarshal(payload, &request); err == nil {
				// Reading beside the loop keeps a kill from waiting for it.
				replies.Go(func() { w.replyHistory(link, process, request) })
			}
		case frameKill:
			process.Kill()
		default:
			err = errors.New("unexpected message from the core")
		}
		if err != nil {
			return err
		}
	}
}

func receiveSpec(link *wire) (Spec, error) {
	var history string
	for {
		kind, payload, err := link.receive()
		if err != nil {
			return Spec{}, err
		}
		switch kind {
		case frameHistory:
			history = string(payload)
		case frameStart:
			spec := Spec{}
			err := json.Unmarshal(payload, &spec)
			spec.History = history
			return spec, err
		default:
			return Spec{}, errors.New("the core sent no session to start")
		}
	}
}

// forwardOutput sends everything Pi prints, and its exit as soon as it happens:
// a process Pi started can hold the output open for longer.
func forwardOutput(link *wire, process Process, finished chan<- struct{}, freeSlot func()) {
	copied := make(chan struct{})
	go func() {
		defer close(copied)
		buffer := make([]byte, maxFrameBytes)
		for {
			n, err := process.Stdout().Read(buffer)
			if n > 0 {
				// After a failed send, keep reading so Pi can exit.
				_ = link.send(frameStdout, buffer[:n])
			}
			if err != nil {
				return
			}
		}
	}()
	_ = process.Wait()
	freeSlot()
	_ = link.send(frameExited, nil)
	<-copied
	_ = link.send(frameOutputEnded, nil)
	close(finished)
}

func changeFile(process Process, payload []byte) error {
	var change fileChange
	if err := json.Unmarshal(payload, &change); err != nil {
		return err
	}
	if change.Remove {
		return process.RemoveFile(change.Name)
	}
	return process.WriteFile(change.Name, change.Content)
}

// A file that cannot be read is an answer, not a reason to end the session.
func (w *Worker) replyHistory(link *wire, process Process, request historyRequest) {
	select {
	case w.reads <- struct{}{}:
		defer func() { <-w.reads }()
	case <-link.closed:
		return
	}
	history, err := process.History(context.Background(), request.Size)
	reply := binary.BigEndian.AppendUint64(make([]byte, 0, 9+len(history)), request.ID)
	if err != nil {
		_ = link.send(frameHistoryReply, append(append(reply, 1), err.Error()...))
		return
	}
	_ = link.send(frameHistoryReply, append(append(reply, 0), history...))
}
