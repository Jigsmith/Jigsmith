// Command jigsmith-agent-worker runs agent sessions for a Jigsmith server on
// another machine (docs/deployment.md, "Agent workers"). It stores nothing and
// needs no access to the server's database, blobs or secrets.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/momja/Jigsmith/internal/agentrun"
)

const (
	defaultAddress = ":8092"
	// defaultSessions fits a 1 GB machine; docs/deployment.md has the figures.
	defaultSessions = 12
	// drainLimit ends before the five minutes Fly allows a stopping machine.
	drainLimit = 280 * time.Second
)

func main() {
	if err := run(); err != nil {
		slog.Error("agent worker stopped", slog.String("err", err.Error()))
		os.Exit(1)
	}
}

func run() error {
	token := os.Getenv("AGENT_WORKER_TOKEN")
	if token == "" {
		return errors.New("AGENT_WORKER_TOKEN is required")
	}
	sessions := defaultSessions
	if raw := os.Getenv("AGENT_WORKER_SESSIONS"); raw != "" {
		var err error
		if sessions, err = strconv.Atoi(raw); err != nil || sessions < 1 {
			return fmt.Errorf("AGENT_WORKER_SESSIONS must be a positive whole number, not %q", raw)
		}
	}
	pi, err := exec.LookPath(envOr("PI_BIN", "pi"))
	if err != nil {
		return err
	}
	// A new directory every time, so nothing left by a crash is ever reused.
	root, err := os.MkdirTemp("", "jigsmith-agent-worker-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(root)

	worker := agentrun.NewWorker(agentrun.Local{PiBin: pi, Root: root}, token, sessions)
	server := &http.Server{
		Addr: envOr("AGENT_WORKER_ADDR", defaultAddress), Handler: worker,
		ReadHeaderTimeout: 10 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	stopping, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	failed := make(chan error, 1)
	go func() { failed <- server.ListenAndServe() }()
	slog.Info("agent worker listening", slog.String("addr", server.Addr), slog.Int("max_sessions", sessions))
	select {
	case err := <-failed:
		return err
	case <-stopping.Done():
	}
	stop() // a second signal ends the process at once
	slog.Info("agent worker draining")
	deadline, cancel := context.WithTimeout(context.Background(), drainLimit)
	defer cancel()
	worker.Drain(deadline)
	return server.Close()
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}
