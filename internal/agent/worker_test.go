package agent

import (
	"context"
	"fmt"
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

// A worker that stops takes idle chats down and lets a turn finish, including
// one whose prompt was accepted but has not started yet.
func TestDrainingWorkerEndsSessionsWhenTheyPause(t *testing.T) {
	m := newLimitedManager(t)
	worker := onWorker(t, m, 2)
	idle, busy := createSession(t, m, 7), createSession(t, m, 7)
	idle.mu.Lock()
	idle.lastActive = time.Now().Add(-drainQuiet)
	idle.mu.Unlock()
	busy.finishPromptAdmission()

	drained := make(chan struct{})
	go func() { worker.Drain(context.Background()); close(drained) }()
	awaitDone(t, idle)
	time.Sleep(2 * drainPoll)
	assert.NotNil(t, m.Get(7, busy.ID), "an accepted prompt is not cut off")

	busy.mu.Lock()
	busy.streaming = true
	busy.lastActive = time.Now().Add(-drainQuiet)
	busy.mu.Unlock()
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

// slowHistory answers each read of the conversation when told to.
type slowHistory struct {
	scratchProcess
	asked chan int64
	reply chan error
}

func (p slowHistory) History(_ context.Context, size int64) (string, error) {
	p.asked <- size
	return fmt.Sprintf("{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"to %d\"}}\n", size), <-p.reply
}

func settlingSession(t *testing.T) (*Session, slowHistory, *capturedTranscriptStore) {
	t.Helper()
	s := newDetachedSession(t, "artifact")
	saved := &capturedTranscriptStore{}
	s.mgr, s.stdin = &Manager{st: saved}, deadPipe{}
	process := slowHistory{newScratchProcess(t), make(chan int64, 8), make(chan error)}
	s.process = process
	return s, process, saved
}

func settleAt(s *Session, size int) {
	s.handleLine(fmt.Appendf(nil, `{"type":"extension_ui_request","message":"jigsmith_transcript_size:%d"}`, size))
	s.handleLine([]byte(`{"type":"agent_settled"}`))
}

// Reading a conversation from another machine can take longer than Stop waits,
// and several turns can finish meanwhile.
func TestNothingWaitsForAConversationBeingSaved(t *testing.T) {
	s, process, saved := settlingSession(t)
	stop := make(chan rpcResponse, 1)
	s.pending["stop"] = stop

	settleAt(s, 1)
	assert.EqualValues(t, 1, <-process.asked)
	require.Len(t, s.backlog, 1, "the turn is announced at once")
	s.handleLine([]byte(`{"type":"agent_start"}`))
	assert.True(t, s.streaming)
	s.handleLine([]byte(`{"type":"response","id":"stop","success":true}`))
	assert.Len(t, stop, 1)
	settleAt(s, 2)
	settleAt(s, 3)
	assert.Empty(t, process.asked, "one conversation is read at a time")

	process.reply <- nil
	assert.EqualValues(t, 3, <-process.asked, "the latest turn stands for those before it")
	process.reply <- nil
	s.persisting.Wait()
	assert.Empty(t, process.asked)
	assert.Contains(t, saved.saved.SessionFile, `"to 3"`)
}

func TestAConversationThatCannotBeReadIsNotSaved(t *testing.T) {
	s, process, saved := settlingSession(t)
	settleAt(s, 1)
	process.reply <- agentrun.ErrLost
	s.persisting.Wait()
	assert.Nil(t, saved.saved)

	settleAt(s, 2)
	process.reply <- nil
	s.persisting.Wait()
	assert.Contains(t, saved.saved.SessionFile, `"to 2"`)
}

func TestATurnTooLargeToKeepLeavesTheOneBeforeIt(t *testing.T) {
	s, process, saved := settlingSession(t)
	settleAt(s, 1)
	<-process.asked
	settleAt(s, 2)
	settleAt(s, agentrun.MaxHistoryBytes+1)
	process.reply <- nil
	process.reply <- nil
	s.persisting.Wait()
	assert.Contains(t, saved.saved.SessionFile, `"to 2"`)
}

// A theme chosen in the next turn is not part of the one still being saved.
func TestALaterThemeChoiceStaysBehindTheTurnBeingSaved(t *testing.T) {
	s, process, saved := settlingSession(t)
	s.committedThemes = []committedTheme{{Token: "earlier", Look: store.LookIris, Position: 1}}
	settleAt(s, 1)
	<-process.asked
	// Placed by what History showed: the earlier choice alone.
	s.mu.Lock()
	s.committedThemes = append(s.committedThemes, committedTheme{Token: "later", Look: store.LookGrove, Position: 2})
	s.mu.Unlock()
	process.reply <- nil
	s.persisting.Wait()

	shown := s.settledTranscript.Messages
	require.Len(t, shown, 2)
	assert.Equal(t, store.LookIris, shown[0].Theme.Look)
	assert.Equal(t, "to 1", shown[1].Text)

	history := projectSessionFile(saved.saved.SessionFile, decodeCommittedThemes(saved.choices))
	require.Len(t, history, 3)
	assert.Equal(t, "to 1", history[1].Text)
	assert.Equal(t, store.LookGrove, history[2].Theme.Look)
}

// Output can outlast the process that printed it. The session stays open for
// whoever is reading, and takes nobody new.
func TestAnExitedSessionCannotBeJoined(t *testing.T) {
	for _, remote := range []bool{false, true} {
		m := newLimitedManager(t)
		path := filepath.Join(t.TempDir(), "pi")
		require.NoError(t, os.WriteFile(path, []byte("#!/bin/sh\nsleep 2 &\n"), 0o700))
		m.cfg.PiBin = path
		if remote {
			onWorker(t, m, 1)
		}
		s, err := m.Create(t.Context(), CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k"})
		require.NoError(t, err)
		<-s.processExited
		assert.Nil(t, m.Get(7, s.ID))
		select {
		case <-s.Done():
			t.Fatal("the session closed before its output ended")
		default:
		}
		awaitDone(t, s)
	}
}

// No idle limit ends a session while its prompt is being written.
func TestAPromptPiNeverReadsEndsTheSession(t *testing.T) {
	_, s, _ := scriptedPi(t, "#!/bin/sh\nexec sleep 300\n")
	s.replyLimit = 200 * time.Millisecond
	require.Error(t, s.Prompt(context.Background(), strings.Repeat("x", 1<<20), nil, nil, ""))
	awaitDone(t, s)
}

// A prompt refused for its size never reached Pi, so nothing Pi saves next
// was made for it.
func TestARefusedPromptDoesNotLabelVersions(t *testing.T) {
	_, s, _ := scriptedPi(t, "#!/bin/sh\nwhile read -r line; do :; done\n")
	s.grant.SetPrompt("the running prompt")
	err := s.Prompt(t.Context(), "too much", nil, []string{strings.Repeat("<", 12<<20)}, "")
	require.ErrorIs(t, err, agentrun.ErrTooLarge)
	assert.Equal(t, "the running prompt", s.grant.Prompt())
	assert.NotNil(t, s.mgr.Get(7, s.ID), "the conversation goes on")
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
