package agentrun

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

// The wire format. After an HTTP upgrade both sides exchange frames: a type
// byte, a flag byte that is 1 when the message continues in a later frame of
// the same type, and a four-byte big-endian length before the payload.
const (
	sessionPath    = "/v1/session"
	healthPath     = "/healthz"
	upgradeName    = "jigsmith-agent/1"
	maxFrameBytes  = 64 << 10
	maxMessage     = MaxHistoryBytes + 1<<10
	heartbeatEvery = 15 * time.Second
	// silenceLimit is how long a peer may say nothing before it is presumed
	// gone. It bounds how long Pi outlives a core that vanished.
	silenceLimit = 45 * time.Second
)

type frameType byte

const (
	framePing frameType = iota + 1
	// Core to worker.
	frameHistory     // the session file to continue, before frameStart
	frameStart       // Spec
	frameStdin       // request ID, then the bytes
	frameFile        // fileChange
	frameReadHistory // historyRequest
	frameKill
	// Worker to core.
	frameStarted
	frameFailed       // why Pi did not start, as text
	frameWritten      // writeResult
	frameStdout       // bytes, unframed
	frameHistoryReply // request ID, one status byte, then the file or an error
	frameDraining
	frameExited      // more output can follow
	frameOutputEnded // the last frame of a session
)

type fileChange struct {
	Name    string `json:"name"`
	Content []byte `json:"content"`
	Remove  bool   `json:"remove"`
}

// writeResult says how much of one frameStdin Pi's input accepted.
type writeResult struct {
	ID      uint64 `json:"id"`
	Written int    `json:"written"`
	Error   string `json:"error"`
}

type historyRequest struct {
	ID   uint64 `json:"id"`
	Size int64  `json:"size"`
}

// wire is one framed connection. Sends may be concurrent; receives may not.
// Frames of different types interleave, so a long message delays nothing else.
type wire struct {
	conn    net.Conn
	reader  *bufio.Reader
	partial map[frameType][]byte

	sending  [frameOutputEnded + 1]sync.Mutex // one message of each type at a time
	writing  sync.Mutex                       // one frame at a time
	received atomic.Int64                     // when the last frame arrived, in Unix nanoseconds
	closing  sync.Once
	closed   chan struct{}
}

// newWire takes over conn, reading first whatever reader already buffered.
func newWire(conn net.Conn, reader *bufio.Reader) *wire {
	w := &wire{conn: conn, reader: reader, partial: map[frameType][]byte{}, closed: make(chan struct{})}
	go w.heartbeat()
	return w
}

func (w *wire) close() {
	w.closing.Do(func() {
		close(w.closed)
		_ = w.conn.Close()
	})
}

func (w *wire) heartbeat() {
	ticker := time.NewTicker(heartbeatEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			if w.send(framePing, nil) != nil {
				return
			}
		case <-w.closed:
			return
		}
	}
}

// send writes one message, or fails with ErrLost. One over maxMessage fails with
// ErrTooLarge and leaves the connection as it was. A failed write may have sent
// part of a frame, so it closes the connection rather than leave the stream
// unreadable. The cause, which names internal addresses, goes to the log only.
func (w *wire) send(kind frameType, payload []byte) error {
	if len(payload) > maxMessage {
		return ErrTooLarge
	}
	w.sending[kind].Lock()
	defer w.sending[kind].Unlock()
	for {
		chunk := payload[:min(len(payload), maxFrameBytes)]
		payload = payload[len(chunk):]
		frame := make([]byte, 6, 6+len(chunk))
		frame[0] = byte(kind)
		if len(payload) > 0 {
			frame[1] = 1
		}
		binary.BigEndian.PutUint32(frame[2:], uint32(len(chunk))) //nolint:gosec // at most maxFrameBytes
		w.writing.Lock()
		_ = w.conn.SetWriteDeadline(time.Now().Add(silenceLimit))
		_, err := w.conn.Write(append(frame, chunk...))
		w.writing.Unlock()
		if err != nil {
			slog.Debug("agent connection write failed", slog.String("err", err.Error()))
			w.close()
			return ErrLost
		}
		if len(payload) == 0 {
			return nil
		}
	}
}

func (w *wire) sendJSON(kind frameType, message any) error {
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return w.send(kind, payload)
}

// receive returns the next message, skipping heartbeats. Stdout is a byte
// stream, so its frames are returned as they arrive.
func (w *wire) receive() (frameType, []byte, error) {
	for {
		_ = w.conn.SetReadDeadline(time.Now().Add(silenceLimit))
		var header [6]byte
		if _, err := io.ReadFull(w.reader, header[:]); err != nil {
			return 0, nil, err
		}
		kind, more, size := frameType(header[0]), header[1] == 1, binary.BigEndian.Uint32(header[2:])
		if size > maxFrameBytes {
			return 0, nil, fmt.Errorf("frame of %d bytes exceeds the limit", size)
		}
		payload := make([]byte, size)
		if _, err := io.ReadFull(w.reader, payload); err != nil {
			return 0, nil, err
		}
		w.received.Store(time.Now().UnixNano())
		switch kind {
		case framePing:
			continue
		case frameStdout:
			return kind, payload, nil
		}
		message := append(w.partial[kind], payload...)
		if len(message) > maxMessage {
			return 0, nil, fmt.Errorf("message exceeds %d bytes", maxMessage)
		}
		if more {
			w.partial[kind] = message
			continue
		}
		delete(w.partial, kind)
		return kind, message, nil
	}
}
