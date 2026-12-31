package agentrun

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/google/uuid"
)

const (
	historyFile = "session.jsonl"
	// tempDir is Pi's TMPDIR. Pi spills oversized output there, which is
	// conversation material and must leave with the session (Exh-9sy8).
	tempDir = "tmp"
	// workingDir is every session's working directory. A session file records
	// the directory it ran in, and Pi refuses to resume one whose directory is
	// gone, so it cannot be the session's own. Pi has no use for one: it has
	// no built-in tools and loads no context files.
	workingDir = "/"
	// outputGrace is how long an exited Pi's remaining output can be read.
	outputGrace = time.Minute
)

// Local runs Pi on this machine.
type Local struct {
	PiBin string
	// Root holds one directory per running session.
	Root string
}

// NewLocal prepares root and proves it can hold sessions, so a machine that
// cannot run any fails at startup.
func NewLocal(piBin, root string) (Local, error) {
	if err := os.MkdirAll(root, 0o700); err != nil {
		return Local{}, fmt.Errorf("create agent work root: %w", err)
	}
	probe, err := os.MkdirTemp(root, "probe-")
	if err != nil {
		return Local{}, fmt.Errorf("write to agent work root: %w", err)
	}
	return Local{PiBin: piBin, Root: root}, os.Remove(probe)
}

// Start writes the session's files and starts Pi. ctx bounds only the start.
func (l Local) Start(ctx context.Context, spec Spec) (Process, error) {
	p := &LocalProcess{Dir: filepath.Join(l.Root, uuid.NewString())}
	started := false
	defer func() {
		if !started {
			_ = p.Release()
		}
	}()
	if err := os.MkdirAll(filepath.Join(p.Dir, tempDir), 0o700); err != nil {
		return nil, fmt.Errorf("create session directory: %w", err)
	}
	for name, content := range spec.Files {
		path, err := p.path(name)
		if err != nil {
			return nil, err
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, fmt.Errorf("create session directory: %w", err)
		}
		if err := p.WriteFile(name, []byte(content)); err != nil {
			return nil, err
		}
	}
	if spec.History != "" {
		if err := p.WriteFile(historyFile, []byte(spec.History)); err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	p.cmd = exec.Command(l.PiBin, p.args(spec)...) //nolint:gosec // the core builds every argument
	p.cmd.Dir = workingDir
	p.cmd.Env = p.env(spec)
	var err error
	if p.stdin, err = p.cmd.StdinPipe(); err != nil {
		return nil, err
	}
	// Not StdoutPipe, which Wait closes with output still unread.
	var output *os.File
	if p.stdout, output, err = os.Pipe(); err != nil {
		return nil, err
	}
	defer output.Close()
	p.cmd.Stdout = output
	stderr, err := p.cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := p.cmd.Start(); err != nil {
		return nil, fmt.Errorf("start pi: %w", err)
	}
	started = true
	go logStderr(spec.SessionID, stderr)
	return p, nil
}

// LocalProcess is a Pi process on this machine.
type LocalProcess struct {
	// Dir is the session's private directory: Pi's HOME, its session file and
	// the files the core hands it.
	Dir    string
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout *os.File
}

func (p *LocalProcess) args(spec Spec) []string {
	args := []string{
		"--mode", "rpc", "--session", filepath.Join(p.Dir, historyFile),
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
		"--no-builtin-tools",
	}
	for _, name := range spec.Extensions {
		args = append(args, "-e", filepath.Join(p.Dir, filepath.FromSlash(name)))
	}
	return append(args, spec.Args...)
}

// env is deliberately not os.Environ(): this process's own secrets must not
// reach a session. HOME is the session directory so Pi cannot read stored
// logins, which would take precedence over the session's key and bill whoever
// they belong to. The fixed entries come last, so a Spec cannot replace them.
func (p *LocalProcess) env(spec Spec) []string {
	var env []string
	for name, value := range spec.Env {
		env = append(env, name+"="+value)
	}
	for name, file := range spec.FileEnv {
		env = append(env, name+"="+filepath.Join(p.Dir, filepath.FromSlash(file)))
	}
	return append(env,
		"PATH="+os.Getenv("PATH"),
		"LANG="+os.Getenv("LANG"),
		"HOME="+p.Dir,
		"TMPDIR="+filepath.Join(p.Dir, tempDir),
	)
}

func (p *LocalProcess) Stdin() io.WriteCloser     { return p.stdin }
func (p *LocalProcess) Stdout() io.Reader         { return p.stdout }
func (p *LocalProcess) Draining() <-chan struct{} { return nil }

func (p *LocalProcess) path(name string) (string, error) {
	local, err := filepath.Localize(name)
	if err != nil {
		return "", fmt.Errorf("session file %q: %w", name, err)
	}
	return filepath.Join(p.Dir, local), nil
}

// WriteFile replaces a file by renaming, so Pi never reads half of one. It
// creates no directory: a late write must not bring a released session back.
func (p *LocalProcess) WriteFile(name string, content []byte) error {
	path, err := p.path(name)
	if err != nil {
		return err
	}
	temporary := path + ".tmp"
	if err := os.WriteFile(temporary, content, 0o600); err != nil {
		return fmt.Errorf("write session file: %w", err)
	}
	return os.Rename(temporary, path)
}

func (p *LocalProcess) RemoveFile(name string) error {
	path, err := p.path(name)
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove session file: %w", err)
	}
	return nil
}

func (p *LocalProcess) History(_ context.Context, size int64) (string, error) {
	return readHistory(filepath.Join(p.Dir, historyFile), size)
}

func (p *LocalProcess) Kill() {
	_ = p.stdin.Close()
	_ = p.cmd.Process.Kill()
}

// Wait leaves what Pi printed last to be read. A process Pi started could hold
// that output open for ever, so reading it ends after outputGrace.
func (p *LocalProcess) Wait() error {
	_ = p.cmd.Wait()
	_ = p.stdout.SetReadDeadline(time.Now().Add(outputGrace))
	return nil
}

func (p *LocalProcess) Release() error {
	_ = p.stdout.Close()
	return os.RemoveAll(p.Dir)
}

func logStderr(sessionID string, stderr io.Reader) {
	lines := bufio.NewScanner(stderr)
	lines.Buffer(make([]byte, 64<<10), 1<<20)
	for lines.Scan() {
		slog.Debug("pi stderr", slog.String("session_id", sessionID), slog.String("line", lines.Text()))
	}
	// A line past the limit ends the scan. Keep reading so Pi never blocks.
	_, _ = io.Copy(io.Discard, stderr)
}

// readHistory reads the exact settled prefix when Pi supplied its size.
// Without one it still returns whole lines, ignoring a partial append.
func readHistory(path string, size int64) (string, error) {
	if size < 0 || size > MaxHistoryBytes {
		return "", fmt.Errorf("session file exceeds the %d bytes kept", MaxHistoryBytes)
	}
	file, err := os.Open(path)
	if size == 0 && errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	defer file.Close()
	if size == 0 {
		return readWholeLines(file, MaxHistoryBytes)
	}
	prefix, err := readWholeLines(io.LimitReader(file, size), size)
	if err == nil && int64(len(prefix)) != size {
		return "", errors.New("session file does not contain the full settled prefix")
	}
	return prefix, err
}

// readWholeLines reads one overflow byte before inspecting lines: an oversized
// unfinished entry must not bypass the limit or allocate its full contents.
func readWholeLines(reader io.Reader, limit int64) (string, error) {
	b, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil {
		return "", err
	}
	if int64(len(b)) > limit {
		return "", fmt.Errorf("session file exceeds the %d bytes kept", limit)
	}
	return string(b[:bytes.LastIndexByte(b, '\n')+1]), nil
}
