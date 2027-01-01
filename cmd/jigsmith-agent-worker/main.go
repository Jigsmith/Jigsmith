// Command jigsmith-agent-worker runs agent sessions for a Jigsmith server on
// another machine (docs/deployment.md, "Agent workers"). It stores nothing and
// needs no access to the server's database, blobs or secrets.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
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
	address := envOr("AGENT_WORKER_ADDR", defaultAddress)
	if err := checkAddress(address); err != nil {
		return err
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return err
	}
	defer listener.Close()
	root, err := emptyRoot(address)
	if err != nil {
		return err
	}
	defer os.RemoveAll(root)
	local, err := agentrun.NewLocal(pi, root)
	if err != nil {
		return err
	}

	worker := agentrun.NewWorker(local, token, sessions)
	server := &http.Server{
		Handler:           worker,
		ReadHeaderTimeout: 10 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	stopping, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()
	slog.Info("agent worker listening", slog.String("addr", address), slog.Int("max_sessions", sessions))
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

// checkAddress requires a real port. The port names this worker's directory, so
// it cannot be left for the system to choose.
func checkAddress(address string) error {
	_, port, err := net.SplitHostPort(address)
	number, numberErr := strconv.ParseUint(port, 10, 16)
	if err != nil || numberErr != nil || number == 0 {
		return fmt.Errorf("AGENT_WORKER_ADDR needs a port number from 1 to 65535, not %q", address)
	}
	return nil
}

// emptyRoot returns this worker's scratch directory without the conversations a
// crash may have left in it. Holding the address first is what makes deleting
// safe: no other running worker can be using the directory named after it.
func emptyRoot(address string) (string, error) {
	// Plain characters only, since extensions resolve files by URL.
	name := regexp.MustCompile(`[^0-9A-Za-z]`).ReplaceAllString(address, "-")
	root := filepath.Join(os.TempDir(), "jigsmith-agent-worker"+name)
	if err := os.RemoveAll(root); err != nil {
		return "", err
	}
	// Mkdir rather than MkdirAll: it refuses a directory someone else just made.
	return root, os.Mkdir(root, 0o700)
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}
