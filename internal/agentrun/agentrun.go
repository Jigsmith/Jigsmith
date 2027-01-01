// Package agentrun runs the Pi subprocess behind one agent session, on this
// machine (Local) or on a pool of workers (Remote). It moves bytes and files
// and nothing else: who may start a session, what it may touch, what it costs
// and what is kept of it stay with internal/agent.
//
// A remote session is one connection, and the connection is its lease. When it
// ends for any reason the worker kills Pi and deletes the session's files, and
// the core sees the process exit. No second record of who owns a session
// exists, so none can disagree.
package agentrun

import (
	"context"
	"errors"
	"io"
)

// MaxHistoryBytes bounds one conversation's Pi session file. The file holds
// every tool result in full, so it grows with the artifact as well as the talk.
const MaxHistoryBytes = 64 << 20

// ErrBusy means every worker that answered is at capacity.
var ErrBusy = errors.New("every agent worker is at capacity")

// ErrLost means the connection to a worker ended, and Pi and its files with it.
var ErrLost = errors.New("the connection to the agent worker ended")

// ErrTooLarge means a message was not sent, because a worker would refuse it.
var ErrTooLarge = errors.New("too large to send to an agent worker")

// Spec describes one Pi process without naming any path, because the machine
// that runs it chooses where its files live.
type Spec struct {
	// SessionID labels log lines.
	SessionID string `json:"session_id"`
	// Files are written before Pi starts, by slash-separated relative name.
	// They carry the extensions, so a worker always runs the core's own copy.
	Files map[string]string `json:"files"`
	// Extensions names the Files that Pi loads, in order.
	Extensions []string `json:"extensions"`
	// Args are the Pi flags that vary by session.
	Args []string `json:"args"`
	// Env is what the extensions and the provider client read. The process
	// receives nothing else from the environment it is started in but PATH
	// and LANG.
	Env map[string]string `json:"env"`
	// FileEnv maps a variable to a session file whose path it should hold.
	FileEnv map[string]string `json:"file_env"`
	// History is the saved Pi session file to continue, or empty.
	History string `json:"-"`
}

// Runner starts Pi processes.
type Runner interface {
	Start(ctx context.Context, spec Spec) (Process, error)
}

// Process is one running Pi. Stdin, WriteFile and RemoveFile take effect in
// the order they are called.
type Process interface {
	Stdin() io.WriteCloser
	// Stdout must be read to its end, or the process stalls. The end can come
	// after Wait returns.
	Stdout() io.Reader
	// WriteFile fails after Release.
	WriteFile(name string, content []byte) error
	// RemoveFile succeeds when the file is already absent.
	RemoveFile(name string) error
	// History reads the first size bytes of Pi's session file, or every
	// complete line when size is 0. It works until Release, even after exit.
	History(ctx context.Context, size int64) (string, error)
	// Kill ends the process without waiting. It is safe to repeat.
	Kill()
	// Wait returns once the process has exited, with ErrLost if that is only
	// known from its machine being gone.
	Wait() error
	// Draining closes when the machine is shutting down and wants the session
	// to end at its next pause. It is nil when that never happens.
	Draining() <-chan struct{}
	// Release deletes the session's files. Call it once, after Wait.
	Release() error
}
