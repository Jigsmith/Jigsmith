package agent

import (
	"context"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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

// Only what people see waits for a finished turn's conversation. Stop's reply,
// the next turn's state and its usage do not, however much is waiting.
func TestOnlyDeliveryWaitsForATurnToBeReadBack(t *testing.T) {
	s, process, pi := readingSession(t)
	events, unsubscribe, _ := s.Subscribe()
	defer unsubscribe()
	stop := make(chan rpcResponse, 1)
	s.pending["stop"] = stop
	noise := `{"type":"noise","text":"` + strings.Repeat("x", 1<<20) + "\"}\n"

	_, err := io.WriteString(pi, `{"type":"agent_settled","turn":1}
{"type":"agent_start"}
`+strings.Repeat(noise, 2+maxEventQueueBytes>>20)+`{"type":"response","id":"stop","command":"abort","success":true}
`)
	require.NoError(t, err)
	select {
	case <-stop:
	case <-time.After(10 * time.Second):
		t.Fatal("the reply waited for the conversation")
	}
	s.mu.Lock()
	assert.True(t, s.streaming, "the next turn is running")
	assert.LessOrEqual(t, s.heldBytes, maxEventQueueBytes)
	s.mu.Unlock()
	assert.Empty(t, events, "nothing overtakes the unfinished turn")

	_, err = io.WriteString(pi, `{"type":"agent_settled","turn":2}
{"type":"last"}
`)
	require.NoError(t, err)
	require.NoError(t, pi.Close())
	<-s.readDone
	<-process.asked
	assert.Empty(t, process.asked, "conversations are read one at a time")
	process.reply <- nil
	process.reply <- nil
	s.publishing.Wait()
	s.persisting.Wait()

	var kinds []string
	for i, event := range s.backlog {
		assert.EqualValues(t, i+int(s.backlog[0].Sequence), event.Sequence)
		if !strings.Contains(string(event.Data), `"noise"`) {
			kinds = append(kinds, string(event.Data))
		}
	}
	require.GreaterOrEqual(t, len(kinds), 2)
	assert.Equal(t, []string{`{"type":"agent_settled","turn":2}`, `{"type":"last"}`}, kinds[len(kinds)-2:])
	assert.Zero(t, s.heldBytes)
	assert.Empty(t, s.held)
}

func TestHeldEventsKeepTheirOrder(t *testing.T) {
	s, process, pi := readingSession(t)
	_, err := io.WriteString(pi, `{"type":"agent_settled","turn":1}
{"type":"agent_start"}
{"type":"agent_settled","turn":2}
{"type":"last"}
`)
	require.NoError(t, err)
	require.NoError(t, pi.Close())
	<-s.readDone
	process.reply <- nil
	process.reply <- nil
	s.publishing.Wait()
	require.Len(t, s.backlog, 4)
	for i, want := range []string{`"turn":1`, `agent_start`, `"turn":2`, `"last"`} {
		assert.Contains(t, string(s.backlog[i].Data), want)
	}
}

// A slow store must not make each finished turn keep its own copy.
func TestOnlyTheLatestWaitingConversationIsSaved(t *testing.T) {
	s, process, pi := readingSession(t)
	release, err := s.acquirePersist(t.Context())
	require.NoError(t, err)
	const turns = 5
	for range turns {
		_, err := io.WriteString(pi, "{\"type\":\"agent_settled\"}\n")
		require.NoError(t, err)
		<-process.asked
		process.reply <- nil
	}
	require.NoError(t, pi.Close())
	<-s.readDone
	s.publishing.Wait()
	s.mu.Lock()
	assert.EqualValues(t, turns, s.unsaved.sequence)
	s.mu.Unlock()
	release()
	s.persisting.Wait()
	assert.Nil(t, s.unsaved)
	assert.NotNil(t, s.mgr.st.(*capturedTranscriptStore).saved)
}

// Whoever is waiting on Pi learns that its machine is gone, not just that a
// request failed.
func TestALostWorkerIsReportedToTheCaller(t *testing.T) {
	_, s, worker := scriptedPi(t, "#!/bin/sh\nwhile read -r line; do :; done\n")
	failed := make(chan error, 1)
	go func() {
		_, err := s.roundTrip(context.Background(), map[string]any{"type": "never_answered"})
		failed <- err
	}()
	require.Eventually(t, func() bool { s.mu.Lock(); defer s.mu.Unlock(); return len(s.pending) == 1 }, 10*time.Second, time.Millisecond)
	time.Sleep(100 * time.Millisecond) // long enough to be delivered
	expired, cancel := context.WithCancel(context.Background())
	cancel()
	worker.Config.Handler.(*agentrun.Worker).Drain(expired) // cuts every connection
	select {
	case err := <-failed:
		require.ErrorIs(t, err, agentrun.ErrLost)
	case <-time.After(10 * time.Second):
		t.Fatal("the caller was left waiting")
	}

	s.stdin = lostPipe{}
	require.ErrorIs(t, s.writePi(t.Context(), []byte("x"), nil), agentrun.ErrLost)
}

type lostPipe struct{ deadPipe }

func (lostPipe) Write(b []byte) (int, error) { return len(b), agentrun.ErrLost }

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
		s.publishing.Wait()
		<-process.killed
		s.broadcast([]byte(`{"type":"after"}`))
		assert.JSONEq(t, `{"type":"after"}`, string((<-events).Data))
		unsubscribe()
		s.persisting.Wait()
		assert.Nil(t, s.mgr.st.(*capturedTranscriptStore).saved)
	}
}
