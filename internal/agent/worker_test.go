package agent

import (
	"context"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/momja/Jigsmith/internal/agentrun"
	"github.com/momja/Jigsmith/internal/store"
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
	// At once: the core counts the place free now, so the worker must too.
	createSession(t, m, 8)
}

// scriptedPi runs script in place of Pi on a one-session worker, and returns
// a session on an artifact the store holds.
func scriptedPi(t *testing.T, script string) (*Manager, *Session, *httptest.Server) {
	t.Helper()
	m := newLimitedManager(t)
	path := filepath.Join(t.TempDir(), "pi")
	require.NoError(t, os.WriteFile(path, []byte(script), 0o700))
	m.cfg.PiBin = path
	worker := httptest.NewServer(agentrun.NewWorker(m.runner(), "token", 1))
	t.Cleanup(worker.Close)
	remote, err := agentrun.NewRemote(worker.URL, "token")
	require.NoError(t, err)
	m.cfg.Runner = remote
	require.NoError(t, m.st.(*store.SQLiteStore).PutArtifact(t.Context(), &store.Artifact{
		ID: "artifact", OwnerID: 7, Title: "Counter", SourceBlobID: "body", Tier: 1,
	}))
	s, err := m.Create(t.Context(), CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k", ArtifactID: "artifact"})
	require.NoError(t, err)
	return m, s, worker
}

func eventsUntilClosed(t *testing.T, events <-chan StreamEvent) []string {
	t.Helper()
	var got []string
	deadline := time.After(10 * time.Second)
	for {
		select {
		case event, open := <-events:
			if !open {
				return got
			}
			got = append(got, string(event.Data))
		case <-deadline:
			t.Fatalf("the stream did not close: %v", got)
		}
	}
}

// Pi can exit with output still on its way to the core.
func TestASessionClosesAfterItsLastOutput(t *testing.T) {
	_, s, _ := scriptedPi(t, "#!/bin/sh\nread -r go\ni=0\nwhile [ $i -lt 2000 ]; do echo '{\"type\":\"noise\"}'; i=$((i+1)); done\necho '{\"type\":\"last\"}'\n")
	events, unsubscribe, _ := s.Subscribe()
	defer unsubscribe()
	_, err := io.WriteString(s.stdin, "go\n")
	require.NoError(t, err)
	got := eventsUntilClosed(t, events)
	require.GreaterOrEqual(t, len(got), 2)
	assert.Contains(t, got[len(got)-2], `"last"`)
	assert.Contains(t, got[len(got)-1], "jigsmith_session_closed")
}

// lostHistory is a worker that disappears just as a turn settles.
type lostHistory struct{ agentrun.Process }

func (lostHistory) History(context.Context, int64) (string, error) { return "", agentrun.ErrLost }

func TestATurnLostWithItsWorkerIsNotAnnounced(t *testing.T) {
	for _, lost := range []bool{false, true} {
		s := newDetachedSession(t, "artifact")
		capture := &capturedTranscriptStore{}
		s.mgr, s.stdin = &Manager{st: capture}, deadPipe{}
		process := newScratchProcess(t)
		s.process = process
		require.NoError(t, process.WriteFile("session.jsonl", []byte("{\"turn\":1}\n")))
		if lost {
			s.process = lostHistory{process}
		}
		events, unsubscribe, _ := s.Subscribe()
		s.handleLine([]byte(`{"type":"agent_settled"}`))
		s.persisting.Wait()
		s.broadcast([]byte(`{"type":"after"}`))
		first := string((<-events).Data)
		unsubscribe()
		assert.Equal(t, lost, first == `{"type":"after"}`, first)
		assert.Equal(t, lost, capture.saved == nil)
	}
}
