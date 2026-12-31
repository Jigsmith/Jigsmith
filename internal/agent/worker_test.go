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
	"github.com/momja/Jigsmith/internal/agentscope"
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

// slowHistory answers a settled turn's read with whatever reply yields.
type slowHistory struct {
	scratchProcess
	asked  chan struct{}
	reply  chan error
	killed chan struct{}
}

func (p slowHistory) History(context.Context, int64) (string, error) {
	p.asked <- struct{}{}
	return "{\"turn\":1}\n", <-p.reply
}

func (p slowHistory) Kill() { p.killed <- struct{}{} }

// readingSession handles whatever is written to the returned pipe as Pi's output.
func readingSession(t *testing.T) (*Session, slowHistory, *io.PipeWriter) {
	t.Helper()
	s := newDetachedSession(t, "artifact")
	s.mgr = &Manager{st: &capturedTranscriptStore{}}
	s.mgr.cfg.Credentials = agentscope.NewRegistry()
	s.readDone, s.stdin = make(chan struct{}), deadPipe{}
	process := slowHistory{newScratchProcess(t), make(chan struct{}, 2), make(chan error, 2), make(chan struct{}, 2)}
	s.process = process
	output, pi := io.Pipe()
	go s.readLoop(output)
	return s, process, pi
}

// Stop gives Pi five seconds to answer, less than a conversation can take to
// arrive. Everything else keeps its place behind the finished turn.
func TestRepliesPassATurnWhoseConversationIsArriving(t *testing.T) {
	s, process, pi := readingSession(t)
	events, unsubscribe, _ := s.Subscribe()
	defer unsubscribe()
	answer, totals := make(chan rpcResponse, 1), make(chan rpcResponse, 1)
	s.pending["stop"], s.pending["totals"] = answer, totals

	_, err := io.WriteString(pi, `{"type":"agent_settled","turn":1}
{"type":"agent_start"}
{"type":"agent_settled","turn":2}
{"type":"last"}
{"type":"response","id":"totals","command":"get_session_stats","success":true}
{"type":"response","id":"stop","command":"abort","success":true}
`)
	require.NoError(t, err)
	select {
	case <-answer:
	case <-time.After(10 * time.Second):
		t.Fatal("the reply waited for the conversation")
	}
	assert.Empty(t, events, "nothing overtakes the unfinished turn")
	assert.Empty(t, totals, "usage totals would be compared with events not yet recorded")

	require.NoError(t, pi.Close())
	<-process.asked
	process.reply <- nil
	<-process.asked
	process.reply <- nil
	<-s.readDone
	assert.Len(t, totals, 1)
	s.persisting.Wait()
	for _, want := range []string{`"turn":1`, `agent_start`, `"turn":2`, `"last"`} {
		assert.Contains(t, string((<-events).Data), want)
	}
	assert.NotNil(t, s.mgr.st.(*capturedTranscriptStore).saved)
}

// A turn that cannot be saved is never reported as finished.
func TestATurnLostWithItsWorkerIsNotAnnounced(t *testing.T) {
	for _, lost := range []error{agentrun.ErrLost, context.DeadlineExceeded} {
		s, process, pi := readingSession(t)
		events, unsubscribe, _ := s.Subscribe()
		process.reply <- lost
		_, err := io.WriteString(pi, "{\"type\":\"agent_settled\"}\n")
		require.NoError(t, err)
		require.NoError(t, pi.Close())
		<-s.readDone
		<-process.killed
		s.broadcast([]byte(`{"type":"after"}`))
		assert.JSONEq(t, `{"type":"after"}`, string((<-events).Data))
		unsubscribe()
		s.persisting.Wait()
		assert.Nil(t, s.mgr.st.(*capturedTranscriptStore).saved)
	}
}
