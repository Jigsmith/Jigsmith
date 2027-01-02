package agent

import (
	"context"
	"encoding/json"
	"image/color"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func referenceScratchManifests(t *testing.T, s *Session) []string {
	t.Helper()
	entries := mustReadDir(t, s.attachmentsDir())
	var out []string
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasPrefix(entry.Name(), referencePromptPrefix) && strings.HasSuffix(entry.Name(), ".json") {
			out = append(out, entry.Name())
		}
	}
	return out
}

func TestRealPiReferencesGuardRefusalKeepsActiveSetAndHidesBytes(t *testing.T) {
	m, sqlite, provider := newReferenceRealPiHarness(t, &Guardrail{Provider: "jigsmith-mock", Model: "jigsmith-mock-1", APIKey: "test"})
	provider.blockMarker = "BLOCKED_POLICY_MARKER"
	s := createReferenceSession(t, m, "")

	imageData := referenceTinyPNG(t, color.RGBA{255, 0, 0, 255})
	allowedCSV := []byte("name,value\nallowed,1\nALLOWED_CSV_MARKER\n")
	stageReferenceAttachment(t, sqlite, s.ID, "att-png", "shot.png", "image/png", imageData)
	stageReferenceAttachment(t, sqlite, s.ID, "att-csv", "allowed.csv", "text/csv", allowedCSV)
	allowed := sendReferencePrompt(t, s, "sub-allowed", "first allowed prompt", nil, &ReferenceSet{Revision: 0, Files: []ReferenceFile{
		{Summary: store.AttachmentSummary{ID: "att-png", Name: "shot.png", MIMEType: "image/png", Size: int64(len(imageData))}, Data: imageData},
		{Summary: store.AttachmentSummary{ID: "att-csv", Name: "allowed.csv", MIMEType: "text/csv", Size: int64(len(allowedCSV))}, Data: allowedCSV},
	}})
	require.NotNil(t, allowed.echo)
	require.Equal(t, 1, provider.agentCount())
	require.GreaterOrEqual(t, provider.guardCount(), 1)
	activeBefore := s.AttachmentState()
	require.Len(t, activeBefore.Attachments, 2)

	blockedCSV := []byte("name,value\nblocked,1\nBLOCKED_POLICY_MARKER\n")
	stageReferenceAttachment(t, sqlite, s.ID, "att-blocked", "blocked.csv", "text/csv", blockedCSV)
	guardBefore := provider.guardCount()
	start := backlogLen(s)
	result, err := s.PromptWithReferences(context.Background(), "sub-blocked", referenceSubmissionFingerprint("sub-blocked"), true, nil,
		"use blocked file", nil, nil, "", referenceSubmissionRefusal, &ReferenceSet{Revision: activeBefore.AttachmentRevision, Files: []ReferenceFile{
			{Summary: store.AttachmentSummary{ID: "att-blocked", Name: "blocked.csv", MIMEType: "text/csv", Size: int64(len(blockedCSV))}, Data: blockedCSV},
		}})
	require.ErrorIs(t, err, ErrPromptBlocked)
	assert.Equal(t, SubmissionRefused, result.Status)
	require.NotNil(t, result.Refusal)
	assert.Equal(t, GuardrailBlockedReply, result.Refusal.Message)

	assert.Greater(t, provider.guardCount(), guardBefore, "the policy screen ran on the staged text")
	screenedText := false
	guardRequests := provider.guardRequestsCopy()
	for _, raw := range guardRequests[guardBefore:] {
		if strings.Contains(raw, "BLOCKED_POLICY_MARKER") && !strings.Contains(raw, "ALLOWED_CSV_MARKER") {
			screenedText = true
		}
	}
	assert.True(t, screenedText, "the guard screen evaluated only this send's staged text attachment")
	assert.Equal(t, 1, provider.agentCount(), "a refused prompt never reaches the agent provider")
	state := s.AttachmentState()
	assert.Equal(t, activeBefore.Attachments, state.Attachments, "a refused send leaves the active set unchanged")
	assert.Equal(t, activeBefore.AttachmentRevision, state.AttachmentRevision)
	assert.Empty(t, mustReadDir(t, filepath.Join(s.attachmentsDir(), referenceFilesDir)), "refused staging is released")
	assert.Empty(t, referenceScratchManifests(t, s))

	events := eventsSince(t, s, start)
	encodedEvents, err := json.Marshal(events)
	require.NoError(t, err)
	eventText := string(encodedEvents)
	assert.Contains(t, eventText, `"jigsmith_guard_blocked"`)
	assert.NotContains(t, eventText, "BLOCKED_POLICY_MARKER")
	assert.NotContains(t, eventText, "blocked.csv")
	sessionBytes, err := os.ReadFile(s.sessionFile)
	require.NoError(t, err)
	for _, forbidden := range []string{"BLOCKED_POLICY_MARKER", "ALLOWED_CSV_MARKER", "blocked.csv", "allowed.csv"} {
		assert.NotContains(t, string(sessionBytes), forbidden)
	}
}

func TestRealPiReferencesStopDuringDelayedGuardDoesNotDispatch(t *testing.T) {
	for _, tc := range []struct {
		name  string
		block bool
	}{
		{name: "late allow"},
		{name: "late block", block: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, sqlite, provider := newReferenceRealPiHarness(t, &Guardrail{Provider: "jigsmith-mock", Model: "jigsmith-mock-1", APIKey: "test"})
			provider.guardEntered = make(chan struct{}, 1)
			provider.guardRelease = make(chan struct{})
			if tc.block {
				provider.blockMarker = "STOPPED_POLICY_MARKER"
			}
			s := createReferenceSession(t, m, "")
			data := []byte("name,value\nstopped,1\nSTOP_GUARD_MARKER\n")
			if tc.block {
				data = []byte("name,value\nstopped,1\nSTOPPED_POLICY_MARKER\n")
			}
			stageReferenceAttachment(t, sqlite, s.ID, "att-stop", "stop.csv", "text/csv", data)
			refs := &ReferenceSet{Revision: 0, Files: []ReferenceFile{
				{Summary: store.AttachmentSummary{ID: "att-stop", Name: "stop.csv", MIMEType: "text/csv", Size: int64(len(data))}, Data: data},
			}}
			type promptOutcome struct {
				result SubmissionResult
				err    error
			}
			start := backlogLen(s)
			promptDone := make(chan promptOutcome, 1)
			go func() {
				result, err := s.PromptWithReferences(context.Background(), "sub-stop", referenceSubmissionFingerprint("sub-stop"), true, nil,
					"stop during screening", nil, nil, "", referenceSubmissionRefusal, refs)
				promptDone <- promptOutcome{result: result, err: err}
			}()
			select {
			case <-provider.guardEntered:
			case <-time.After(15 * time.Second):
				t.Fatal("guard screen never started")
			}
			require.NotEmpty(t, provider.guardRequestsCopy())
			abortCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			abortDone := make(chan error, 1)
			go func() { abortDone <- s.AbortSubmission(abortCtx, "sub-stop") }()
			select {
			case err := <-abortDone:
				require.NoError(t, err, "scoped Stop returns without waiting for the delayed screen")
			case <-time.After(3 * time.Second):
				t.Fatal("scoped Stop did not return while the guard screen was delayed")
			}
			close(provider.guardRelease)
			var outcome promptOutcome
			select {
			case outcome = <-promptDone:
			case <-time.After(20 * time.Second):
				t.Fatal("stopped prompt did not return")
			}
			require.ErrorIs(t, outcome.err, ErrSubmissionStopped)
			assert.Equal(t, SubmissionRefused, outcome.result.Status)
			require.NotNil(t, outcome.result.Refusal)
			assert.Equal(t, ErrSubmissionStopped.Error(), outcome.result.Refusal.Message)
			require.Eventually(t, func() bool {
				return s.AttachmentState().Running == false && len(s.AttachmentState().Attachments) == 0
			}, 5*time.Second, 10*time.Millisecond)
			assert.Zero(t, provider.agentCount(), "a stopped delayed guard must never dispatch the agent provider")
			assert.Empty(t, s.AttachmentState().Attachments)
			assert.Empty(t, mustReadDir(t, filepath.Join(s.attachmentsDir(), referenceFilesDir)))
			assert.Empty(t, referenceScratchManifests(t, s))
			if tc.block {
				events := eventsSince(t, s, start)
				encoded, err := json.Marshal(events)
				require.NoError(t, err)
				assert.NotContains(t, string(encoded), `"jigsmith_guard_blocked"`, "a late refusal for a stopped prompt must not surface")
			}
		})
	}
}

func TestGuardRefusalAfterCallerLossReleasesStagedReference(t *testing.T) {
	s := newDetachedSession(t, "artifact")
	s.workDir = t.TempDir()
	s.mgr = &Manager{}
	st, err := s.stageReferences("sub-lost", referenceTestFiles())
	require.NoError(t, err)
	require.NoError(t, s.writeReferenceManifest(st, "lost caller"))
	require.NoError(t, s.admitReferences(st))
	pendingSubmission(t, s, "sub-lost", SubmissionUnknown)
	require.NotEmpty(t, referenceScratchManifests(t, s))
	require.True(t, s.AttachmentInUse("att-png"))

	s.handleLine([]byte(`{"type":"extension_ui_request","method":"notify","message":"jigsmith_guard:blocked policy"}`))
	_, ticket := s.TicketState("sub-lost")
	assert.Equal(t, SubmissionRefused, ticket.Status)
	assert.Empty(t, referenceScratchManifests(t, s))
	assert.Empty(t, mustReadDir(t, filepath.Join(s.attachmentsDir(), referenceFilesDir)))
	assert.False(t, s.AttachmentInUse("att-png"))

	next := &ReferenceSet{Revision: 0, Files: []ReferenceFile{{
		Summary: store.AttachmentSummary{ID: "att-next", Name: "next.csv", MIMEType: "text/csv", Size: 4},
		Data:    []byte("a,b\n"),
	}}}
	nextStaged, err := s.stageReferences("sub-next", next)
	require.NoError(t, err)
	require.NoError(t, s.writeReferenceManifest(nextStaged, "next"))
	require.NoError(t, s.admitReferences(nextStaged), "terminal refusal must release the pending binding")
	s.discardStagedReferences(nextStaged)
}

func TestRealPiReferencesDisconnectDuringScreeningKeepsAdmission(t *testing.T) {
	for _, tc := range []struct {
		name  string
		block bool
	}{
		{name: "late allow"},
		{name: "late refusal", block: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, sqlite, provider := newReferenceRealPiHarness(t, &Guardrail{Provider: "jigsmith-mock", Model: "jigsmith-mock-1", APIKey: "test"})
			provider.guardEntered = make(chan struct{}, 4)
			provider.guardRelease = make(chan struct{})
			if tc.block {
				provider.blockMarker = "DISCONNECT_POLICY_MARKER"
			}
			s := createReferenceSession(t, m, "")
			data := []byte("name,value\nDISCONNECT_FILE_MARKER,1\n")
			if tc.block {
				data = []byte("name,value\nDISCONNECT_POLICY_MARKER,1\n")
			}
			stageReferenceAttachment(t, sqlite, s.ID, "att-disconnect", "disconnect.csv", "text/csv", data)
			refs := &ReferenceSet{Revision: 0, Files: []ReferenceFile{{
				Summary: store.AttachmentSummary{ID: "att-disconnect", Name: "disconnect.csv", MIMEType: "text/csv", Size: int64(len(data))},
				Data:    data,
			}}}
			events, unsubscribe, _ := s.Subscribe()
			defer unsubscribe()

			ctxA, cancelA := context.WithCancel(context.Background())
			defer cancelA()
			type promptOutcome struct {
				result SubmissionResult
				err    error
			}
			doneA := make(chan promptOutcome, 1)
			go func() {
				result, err := s.PromptWithReferences(ctxA, "sub-disconnect", referenceSubmissionFingerprint("sub-disconnect"), true, nil,
					"A disconnected message", nil, nil, "", referenceSubmissionRefusal, refs)
				doneA <- promptOutcome{result: result, err: err}
			}()
			select {
			case <-provider.guardEntered:
			case <-time.After(15 * time.Second):
				t.Fatal("A's screening never started")
			}
			cancelA()
			var outcomeA promptOutcome
			select {
			case outcomeA = <-doneA:
			case <-time.After(5 * time.Second):
				t.Fatal("disconnected A did not return promptly")
			}
			require.ErrorIs(t, outcomeA.err, context.Canceled)
			assert.Equal(t, SubmissionUnknown, outcomeA.result.Status)

			doneB := make(chan error, 1)
			go func() { doneB <- s.Prompt(context.Background(), "B plain message", nil, nil, "") }()
			select {
			case <-provider.guardEntered:
				t.Fatal("B reached Pi input screening while A's decision was still pending")
			case <-time.After(400 * time.Millisecond):
			}
			close(provider.guardRelease)

			var promptErr error
			select {
			case promptErr = <-doneB:
			case <-time.After(20 * time.Second):
				t.Fatal("plain B did not finish after A's decision")
			}
			if tc.block {
				require.NoError(t, promptErr, "plain B is admitted once the late refusal clears the pending binding")
			} else {
				require.ErrorIs(t, promptErr, ErrAttachmentsChanged, "plain B cannot claim A's accepted binding")
			}

			var userEchoes []map[string]any
			blocked := false
			deadline := time.After(20 * time.Second)
			for {
				select {
				case event := <-events:
					var parsed map[string]any
					require.NoError(t, json.Unmarshal(event.Data, &parsed))
					switch parsed["type"] {
					case "jigsmith_guard_blocked":
						blocked = true
					case "message_end":
						if message, ok := parsed["message"].(map[string]any); ok && message["role"] == "user" {
							userEchoes = append(userEchoes, parsed)
						}
					case "agent_settled":
						goto settled
					}
				case <-deadline:
					t.Fatal("turn did not settle")
				}
			}
		settled:
			require.Len(t, userEchoes, 1, "only the admitted prompt reached Pi")
			assert.Equal(t, 1, provider.agentCount(), "only one prompt reached the agent model")
			request, _ := provider.agentRequestAt(t, 0)
			if tc.block {
				assert.True(t, blocked)
				assert.Equal(t, 2, provider.guardCount(), "A's screen and B's screen ran")
				assert.Contains(t, request, "B plain message")
				assert.NotContains(t, request, "A disconnected message")
				assert.NotContains(t, request, "DISCONNECT_POLICY_MARKER")
				_, hasSubmission := userEchoes[0]["submission_id"]
				assert.False(t, hasSubmission, "B must not inherit A's submission id")
				_, hasAttachments := userEchoes[0]["attachments"]
				assert.False(t, hasAttachments, "B must not inherit A's file label")
				state := s.AttachmentState()
				assert.Empty(t, state.Attachments)
				assert.Zero(t, state.AttachmentRevision)
			} else {
				assert.False(t, blocked)
				assert.Equal(t, 1, provider.guardCount(), "B was refused before reaching Pi's screen")
				assert.Contains(t, request, "A disconnected message")
				assert.Contains(t, request, "DISCONNECT_FILE_MARKER")
				assert.NotContains(t, request, "B plain message")
				assert.Equal(t, "sub-disconnect", userEchoes[0]["submission_id"])
				assert.Equal(t, []string{"att-disconnect"}, referenceEchoAttachments(t, userEchoes[0]))
				state := s.AttachmentState()
				require.Len(t, state.Attachments, 1)
				assert.Equal(t, "att-disconnect", state.Attachments[0].ID)
				assert.Equal(t, uint64(1), state.AttachmentRevision)
			}
			require.Eventually(t, func() bool {
				return len(mustReadDir(t, filepath.Join(s.attachmentsDir(), referenceFilesDir))) == 0 &&
					len(referenceScratchManifests(t, s)) == 0
			}, 5*time.Second, 10*time.Millisecond)
			sessionBytes, err := os.ReadFile(s.sessionFile)
			require.NoError(t, err)
			if tc.block {
				assert.Contains(t, string(sessionBytes), "B plain message")
				assert.NotContains(t, string(sessionBytes), "A disconnected message")
				assert.NotContains(t, string(sessionBytes), `"jigsmith_attachments"`)
			} else {
				assert.Contains(t, string(sessionBytes), "A disconnected message")
				assert.Contains(t, string(sessionBytes), `"attachments":["att-disconnect"]`)
				assert.NotContains(t, string(sessionBytes), "B plain message")
			}
			spend, err := sqlite.InstanceAgentSpend(context.Background(), time.Time{})
			require.NoError(t, err)
			assert.Greater(t, spend.InputTokens, int64(0), "the guard screen's usage is still metered")
		})
	}
}

func TestRealPiReferencesDisconnectStopLateRefusalRetiresOwnership(t *testing.T) {
	m, sqlite, provider := newReferenceRealPiHarness(t, &Guardrail{Provider: "jigsmith-mock", Model: "jigsmith-mock-1", APIKey: "test"})
	provider.guardEntered = make(chan struct{}, 4)
	provider.guardRelease = make(chan struct{})
	provider.blockMarker = "LATE_STOP_POLICY_MARKER"
	s := createReferenceSession(t, m, "")
	data := []byte("name,value\nLATE_STOP_POLICY_MARKER,1\n")
	stageReferenceAttachment(t, sqlite, s.ID, "att-late-stop", "late-stop.csv", "text/csv", data)
	var refused atomic.Int32
	refs := &ReferenceSet{Revision: 0, Files: []ReferenceFile{{
		Summary: store.AttachmentSummary{ID: "att-late-stop", Name: "late-stop.csv", MIMEType: "text/csv", Size: int64(len(data))},
		Data:    data,
	}}, OnRefused: func() { refused.Add(1) }}
	events, unsubscribe, _ := s.Subscribe()
	defer unsubscribe()

	ctxA, cancelA := context.WithCancel(context.Background())
	defer cancelA()
	type outcome struct {
		result SubmissionResult
		err    error
	}
	doneA := make(chan outcome, 1)
	go func() {
		result, err := s.PromptWithReferences(ctxA, "sub-late-stop", referenceSubmissionFingerprint("sub-late-stop"), true, nil,
			"A stopped during screening", nil, nil, "", referenceSubmissionRefusal, refs)
		doneA <- outcome{result: result, err: err}
	}()
	select {
	case <-provider.guardEntered:
	case <-time.After(15 * time.Second):
		t.Fatal("A's screening never started")
	}
	cancelA()
	var outA outcome
	select {
	case outA = <-doneA:
	case <-time.After(5 * time.Second):
		t.Fatal("disconnected A did not return promptly")
	}
	require.ErrorIs(t, outA.err, context.Canceled)
	assert.Equal(t, SubmissionUnknown, outA.result.Status)

	abortCtx, cancelAbort := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelAbort()
	abortDone := make(chan error, 1)
	go func() { abortDone <- s.AbortSubmission(abortCtx, "sub-late-stop") }()
	select {
	case err := <-abortDone:
		require.NoError(t, err)
	case <-time.After(3 * time.Second):
		t.Fatal("scoped Stop did not return while A's screen was delayed")
	}
	require.Eventually(t, func() bool {
		return len(mustReadDir(t, filepath.Join(s.attachmentsDir(), referenceFilesDir))) == 0 &&
			len(referenceScratchManifests(t, s)) == 0
	}, 5*time.Second, 10*time.Millisecond, "Stop releases A's staged scratch")

	released := false
	defer func() {
		if !released {
			close(provider.guardRelease)
		}
	}()
	close(provider.guardRelease)
	released = true

	require.Eventually(t, func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		r := s.submissions["sub-late-stop"]
		return r != nil && r.status == SubmissionRefused && s.activeSubmission == ""
	}, 10*time.Second, 20*time.Millisecond, "the late refusal must retire A before admission opens")
	s.mu.Lock()
	refusal := cloneSubmissionRefusal(s.submissions["sub-late-stop"].refusal)
	s.mu.Unlock()
	require.NotNil(t, refusal)
	assert.Equal(t, ErrSubmissionStopped.Error(), refusal.Message)
	require.Eventually(t, func() bool { return refused.Load() == 1 }, 10*time.Second, 20*time.Millisecond,
		"the stopped send releases its new inventory exactly once")

	doneB := make(chan error, 1)
	go func() { doneB <- s.Prompt(context.Background(), "B plain message", nil, nil, "") }()
	select {
	case promptErr := <-doneB:
		require.NoError(t, promptErr)
	case <-time.After(20 * time.Second):
		t.Fatal("plain B did not finish after A's late refusal")
	}

	var userEchoes []map[string]any
	blocked := false
	settled := false
	deadline := time.After(20 * time.Second)
	for !settled {
		select {
		case event := <-events:
			var parsed map[string]any
			require.NoError(t, json.Unmarshal(event.Data, &parsed))
			switch parsed["type"] {
			case "jigsmith_guard_blocked":
				blocked = true
			case "message_end":
				if message, ok := parsed["message"].(map[string]any); ok && message["role"] == "user" {
					userEchoes = append(userEchoes, parsed)
				}
			case "agent_settled":
				settled = true
			}
		case <-deadline:
			t.Fatal("B did not settle")
		}
	}
	require.Len(t, userEchoes, 1, "only B reached Pi")
	assert.False(t, blocked, "a late refusal for a stopped prompt must not surface")
	_, hasSubmission := userEchoes[0]["submission_id"]
	assert.False(t, hasSubmission, "B must not inherit A's submission id")
	_, hasAttachments := userEchoes[0]["attachments"]
	assert.False(t, hasAttachments, "B must not inherit A's attachment label")
	assert.Equal(t, 1, provider.agentCount(), "only one prompt reached the agent model")
	request, _ := provider.agentRequestAt(t, 0)
	assert.Contains(t, request, "B plain message")
	assert.NotContains(t, request, "A stopped during screening")
	assert.NotContains(t, request, "LATE_STOP_POLICY_MARKER")
	assert.Equal(t, 2, provider.guardCount(), "A's screen and B's screen ran")
	state := s.AttachmentState()
	assert.Empty(t, state.Attachments)
	assert.Zero(t, state.AttachmentRevision)
	_, ticket := s.TicketState("sub-late-stop")
	assert.Equal(t, SubmissionRefused, ticket.Status)
	assert.Empty(t, referenceScratchManifests(t, s))
	assert.Empty(t, mustReadDir(t, filepath.Join(s.attachmentsDir(), referenceFilesDir)))
	sessionBytes, err := os.ReadFile(s.sessionFile)
	require.NoError(t, err)
	assert.Contains(t, string(sessionBytes), "B plain message")
	assert.NotContains(t, string(sessionBytes), "A stopped during screening")
	assert.NotContains(t, string(sessionBytes), `"jigsmith_attachments"`)
}

func TestRealPiSubmissionProcessExitDuringScreeningStaysUnknown(t *testing.T) {
	m, _, provider := newReferenceRealPiHarness(t, &Guardrail{Provider: "jigsmith-mock", Model: "jigsmith-mock-1", APIKey: "test"})
	provider.guardEntered = make(chan struct{}, 1)
	provider.guardRelease = make(chan struct{})
	s := createReferenceSession(t, m, "")

	released := false
	defer func() {
		if !released {
			close(provider.guardRelease)
		}
	}()
	type outcome struct {
		result SubmissionResult
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		result, err := s.PromptSubmission(context.Background(), "sub-exit-screening", [32]byte{7}, true, nil,
			"exit during screening", nil, nil, "", referenceSubmissionRefusal)
		done <- outcome{result: result, err: err}
	}()
	select {
	case <-provider.guardEntered:
	case <-time.After(15 * time.Second):
		t.Fatal("screening never started")
	}
	require.NoError(t, s.cmd.Process.Kill())
	var out outcome
	select {
	case out = <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("killed screening prompt did not return")
	}
	close(provider.guardRelease)
	released = true
	require.Error(t, out.err)
	assert.Equal(t, SubmissionUnknown, out.result.Status, "process exit before acceptance stays unknown")
	_, ticket := s.TicketState("sub-exit-screening")
	assert.Equal(t, SubmissionUnknown, ticket.Status)
	assert.Zero(t, provider.agentCount(), "no agent request was made before the process died")
	assert.GreaterOrEqual(t, provider.guardCount(), 1)
	s.mu.Lock()
	active := s.activeSubmission
	s.mu.Unlock()
	assert.Empty(t, active)
}
