package agent

import (
	"context"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/momja/Jigsmith/internal/agentrun"
)

// onWorker moves a manager's sessions behind a real worker connection.
func onWorker(t *testing.T, m *Manager, sessions int) *agentrun.Worker {
	t.Helper()
	worker := agentrun.NewWorker(m.runner(), "token", sessions)
	server := httptest.NewServer(worker)
	t.Cleanup(server.Close)
	remote, err := agentrun.NewRemote(server.URL, "token")
	require.NoError(t, err)
	m.cfg.Runner = remote
	return worker
}

func awaitDone(t *testing.T, s *Session) {
	t.Helper()
	select {
	case <-s.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("session did not end")
	}
}

// A worker that stops takes idle chats down at once and lets a turn finish.
func TestDrainingWorkerEndsSessionsWhenTheyPause(t *testing.T) {
	m := newLimitedManager(t)
	worker := onWorker(t, m, 2)
	idle, busy := createSession(t, m, 7), createSession(t, m, 7)
	busy.mu.Lock()
	busy.streaming = true
	busy.mu.Unlock()

	drained := make(chan struct{})
	go func() { worker.Drain(context.Background()); close(drained) }()
	awaitDone(t, idle)
	time.Sleep(2 * drainPoll)
	assert.NotNil(t, m.Get(7, busy.ID), "a running turn is not interrupted")

	busy.mu.Lock()
	busy.streaming = false
	busy.mu.Unlock()
	awaitDone(t, busy)
	<-drained
}

func TestFullWorkersRefuseLikeAFullInstance(t *testing.T) {
	m := newLimitedManager(t)
	onWorker(t, m, 1)
	first := createSession(t, m, 7)
	_, err := m.Create(context.Background(), CreateOpts{OwnerID: 8, Provider: "anthropic"})
	require.ErrorIs(t, err, ErrInstanceSessionLimit)

	m.Close(7, first.ID)
	awaitDone(t, first)
	require.Eventually(t, func() bool {
		_, err := m.Create(context.Background(), CreateOpts{OwnerID: 8, Provider: "anthropic"})
		return err == nil
	}, 5*time.Second, 20*time.Millisecond, "a refused start holds no place")
}
