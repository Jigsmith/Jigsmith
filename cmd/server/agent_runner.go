package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"

	"github.com/momja/Jigsmith/internal/agentrun"
)

// agentRunnerFromEnv chooses where agent sessions run: on the worker pool at
// AGENT_WORKER_URL, or on this machine. It returns nil when neither is
// possible because Pi is not installed.
func agentRunnerFromEnv(piBin, root string) (agentrun.Runner, error) {
	address, token := os.Getenv("AGENT_WORKER_URL"), os.Getenv("AGENT_WORKER_TOKEN")
	if address != "" {
		return agentrun.NewRemote(address, token)
	}
	if token != "" {
		return nil, errors.New("AGENT_WORKER_TOKEN is set without AGENT_WORKER_URL")
	}
	path, err := exec.LookPath(piBin)
	if err != nil {
		return nil, nil //nolint:nilnil // a missing Pi disables the agent and is not a failure
	}
	return agentrun.Local{PiBin: path, Root: root}, nil
}

func positiveIntFromEnv(name string, fallback int) (int, error) {
	raw := os.Getenv(name)
	if raw == "" {
		return fallback, nil
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value < 1 {
		return 0, fmt.Errorf("%s must be a positive whole number, not %q", name, raw)
	}
	return value, nil
}
