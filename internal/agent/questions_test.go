package agent

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type questionStdin struct {
	bytes.Buffer
	fail bool
}

func (w *questionStdin) Close() error { return nil }
func (w *questionStdin) Write(p []byte) (int, error) {
	if w.fail {
		return 0, errors.New("broken pipe")
	}
	return w.Buffer.Write(p)
}

func newQuestionSession(t *testing.T) (*Session, *questionStdin) {
	t.Helper()
	input := &questionStdin{}
	s := &Session{stdin: input, mgr: &Manager{}, subs: map[*eventSubscriber]struct{}{}, streaming: true}
	questions := []Question{
		{ID: "view", Question: "How would you like to see your plans?", Options: []QuestionOption{{Label: "Weekly"}, {Label: "List"}}},
		{ID: "goal", Question: "What should this help you do?"},
	}
	payload, _ := json.Marshal(QuestionRequest{ToolCallID: "tool-1", Questions: questions})
	line, _ := json.Marshal(map[string]string{"type": "extension_ui_request", "id": "request-1", "method": "input", "title": questionDialogTitle, "placeholder": string(payload)})
	s.handleLine(line)
	return s, input
}

func TestQuestionAnswersReachTheWaitingToolOnce(t *testing.T) {
	s, input := newQuestionSession(t)
	request, ok := s.Questions("request-1")
	require.True(t, ok)
	assert.True(t, request.Pending)
	assert.Contains(t, string(s.backlog[0].Data), "jigsmith_interaction")
	answers := []QuestionAnswer{{ID: "view", Selected: []string{"Weekly"}}, {ID: "goal", Text: "Plan meals"}}
	require.NoError(t, s.AnswerQuestions(request.ID, QuestionResponse{Answers: answers}))
	var response struct {
		Type, ID, Value string
		Cancelled       bool
	}
	require.NoError(t, json.Unmarshal(input.Bytes(), &response))
	assert.Equal(t, "extension_ui_response", response.Type)
	assert.Equal(t, request.ID, response.ID)
	assert.False(t, response.Cancelled)
	encoded, _ := json.Marshal(map[string]any{"requestId": request.ID, "answers": answers})
	assert.JSONEq(t, string(encoded), response.Value)
	assert.ErrorIs(t, s.AnswerQuestions(request.ID, QuestionResponse{Answers: answers}), ErrQuestionExpired)
	assert.Equal(t, 1, bytes.Count(input.Bytes(), []byte("\n")))
}

func TestInvalidQuestionAnswersLeaveTheFormOpen(t *testing.T) {
	for _, answers := range [][]QuestionAnswer{
		nil,
		{{ID: "view", Selected: []string{"invented"}}, {ID: "goal", Text: "a"}},
		{{ID: "view", Selected: []string{"Weekly", "List"}}, {ID: "goal", Text: "a"}},
		{{ID: "view", Selected: []string{"Weekly"}}, {ID: "goal", Text: "  "}},
		{{ID: "view", Text: "a"}, {ID: "view", Text: "b"}},
	} {
		s, input := newQuestionSession(t)
		assert.ErrorIs(t, s.AnswerQuestions("request-1", QuestionResponse{Answers: answers}), ErrInvalidAnswer)
		request, _ := s.Questions("request-1")
		assert.True(t, request.Pending)
		assert.Empty(t, input.String())
	}
}

func TestQuestionMessageCanRedirectTheWholeBatch(t *testing.T) {
	s, input := newQuestionSession(t)
	message := "Actually, make a shopping list instead."
	require.NoError(t, s.AnswerQuestions("request-1", QuestionResponse{Message: message}))
	request, _ := s.Questions("request-1")
	assert.False(t, request.Pending)
	assert.False(t, request.Cancelled)
	assert.Empty(t, request.Answers)
	assert.Equal(t, message, request.Message)
	var response struct{ Value string }
	require.NoError(t, json.Unmarshal(input.Bytes(), &response))
	assert.JSONEq(t, `{"message":"Actually, make a shopping list instead.","requestId":"request-1"}`, response.Value)
	assert.ErrorIs(t, s.AnswerQuestions("request-1", QuestionResponse{Message: message}), ErrQuestionExpired)
}

func TestInvalidQuestionMessagesLeaveTheRequestOpen(t *testing.T) {
	for _, response := range []QuestionResponse{
		{Message: "   "},
		{Message: strings.Repeat("a", 8001)},
		{Message: "A new direction", Answers: []QuestionAnswer{{ID: "view", Text: "Weekly"}}},
		{Message: "A new direction", Cancelled: true},
	} {
		s, input := newQuestionSession(t)
		assert.ErrorIs(t, s.AnswerQuestions("request-1", response), ErrInvalidAnswer)
		request, _ := s.Questions("request-1")
		assert.True(t, request.Pending)
		assert.Empty(t, input.String())
	}
}

func TestQuestionLimitsCountUnicodeCharacters(t *testing.T) {
	question := Question{ID: strings.Repeat("界", 64), Question: strings.Repeat("界", 2000), Options: []QuestionOption{{Label: strings.Repeat("界", 200), Description: strings.Repeat("界", 1000)}}}
	assert.True(t, validQuestions([]Question{question}))
	answer := QuestionAnswer{ID: question.ID, Text: strings.Repeat("界", 8000)}
	assert.NoError(t, validateAnswers([]Question{question}, []QuestionAnswer{answer}))
	assert.NoError(t, validateQuestionResponse([]Question{question}, QuestionResponse{Message: answer.Text}))
	answer.Text += "界"
	assert.ErrorIs(t, validateAnswers([]Question{question}, []QuestionAnswer{answer}), ErrInvalidAnswer)
	assert.ErrorIs(t, validateQuestionResponse([]Question{question}, QuestionResponse{Message: answer.Text}), ErrInvalidAnswer)
	for _, field := range []string{"id", "question", "label", "description"} {
		copy := question
		copy.Options = append([]QuestionOption(nil), question.Options...)
		switch field {
		case "id":
			copy.ID += "界"
		case "question":
			copy.Question += "界"
		case "label":
			copy.Options[0].Label += "界"
		case "description":
			copy.Options[0].Description += "界"
		}
		assert.False(t, validQuestions([]Question{copy}), field)
	}
}

func TestQuestionReplyPreservesAttachmentsAndSelectionFile(t *testing.T) {
	s, input := newQuestionSession(t)
	s.workDir = t.TempDir()
	reply := QuestionResponse{Message: "Make this larger", Images: []ImageContent{{Type: "image", Data: "base64", MimeType: "image/png"}}, Snippets: []string{"<button>Selected</button>"}}
	require.NoError(t, s.AnswerQuestions("request-1", reply))
	var wire struct{ Value string }
	require.NoError(t, json.Unmarshal(input.Bytes(), &wire))
	var delivered QuestionResponse
	require.NoError(t, json.Unmarshal([]byte(wire.Value), &delivered))
	assert.Equal(t, reply, delivered)
	selection, err := os.ReadFile(filepath.Join(s.workDir, selectionFile))
	require.NoError(t, err)
	assert.JSONEq(t, `["<button>Selected</button>"]`, string(selection))
}

func TestRefusedQuestionReplyIsRemovedFromTheLiveSummary(t *testing.T) {
	s, _ := newQuestionSession(t)
	require.NoError(t, s.AnswerQuestions("request-1", QuestionResponse{Message: "refused text"}))
	s.handleLine([]byte(`{"type":"tool_execution_end","toolCallId":"tool-1","toolName":"ask_user","result":{"details":{"jigsmith":"questions_answered","requestId":"request-1","blocked":true}}}`))
	request, _ := s.Questions("request-1")
	assert.True(t, request.Blocked)
	assert.True(t, request.Cancelled)
	assert.False(t, request.Pending)
	assert.Empty(t, request.Message)
	assert.Empty(t, request.Answers)
}

func TestUnfinishedQuestionArgumentsCannotInventAUserReply(t *testing.T) {
	messages := ProjectMessageDump(`[{"role":"assistant","content":[{"type":"toolCall","id":"q","name":"ask_user","arguments":{"questions":[{"id":"q","question":"Which layout?"}],"message":"invented user reply","answers":[{"id":"q","text":"invented answer"}],"blocked":true}}]}]`)
	require.Len(t, messages, 1)
	require.NotNil(t, messages[0].Questions)
	assert.True(t, messages[0].Questions.Cancelled)
	assert.False(t, messages[0].Questions.Blocked)
	assert.Empty(t, messages[0].Questions.Message)
	assert.Empty(t, messages[0].Questions.Answers)
}

func TestQuestionWriteFailureCanBeRetried(t *testing.T) {
	s, input := newQuestionSession(t)
	input.fail = true
	assert.Error(t, s.AnswerQuestions("request-1", QuestionResponse{Cancelled: true}))
	request, _ := s.Questions("request-1")
	assert.True(t, request.Pending)
	input.fail = false
	require.NoError(t, s.AnswerQuestions("request-1", QuestionResponse{Cancelled: true}))
	request, _ = s.Questions("request-1")
	assert.True(t, request.Cancelled)
	assert.Empty(t, request.Answers)
}

func TestConcurrentQuestionResponsesHaveOneWinner(t *testing.T) {
	s, input := newQuestionSession(t)
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for range 2 {
		wg.Add(1)
		go func() { defer wg.Done(); results <- s.AnswerQuestions("request-1", QuestionResponse{Cancelled: true}) }()
	}
	wg.Wait()
	first, second := <-results, <-results
	loser := func(err error) bool {
		return errors.Is(err, ErrQuestionExpired) || errors.Is(err, ErrInteractionBusy) || errors.Is(err, ErrInteractionStale)
	}
	assert.True(t, (first == nil && loser(second)) || (second == nil && loser(first)))
	assert.Equal(t, 1, bytes.Count(input.Bytes(), []byte("\n")))
}

func TestToolCompletionCancelsAnUnansweredQuestion(t *testing.T) {
	s, _ := newQuestionSession(t)
	s.handleLine([]byte(`{"type":"tool_execution_end","toolCallId":"tool-1","toolName":"ask_user"}`))
	request, _ := s.Questions("request-1")
	assert.False(t, request.Pending)
	assert.True(t, request.Cancelled)
	assert.ErrorIs(t, s.AnswerQuestions("request-1", QuestionResponse{Cancelled: true}), ErrQuestionExpired)
}

func TestQuestionAllowsMultipleSelectionsAndCustomDetails(t *testing.T) {
	s, _ := newQuestionSession(t)
	interaction := s.interactions["request-1"]
	request := *interaction.Questions
	request.Questions[0].MultiSelect = true
	interaction.Questions = &request
	s.interactions[request.ID] = interaction
	answers := []QuestionAnswer{{ID: "view", Selected: []string{"Weekly", "List"}, Text: "Show both together"}, {ID: "goal", Text: "Planning meals"}}
	require.NoError(t, s.AnswerQuestions(request.ID, QuestionResponse{Answers: answers}))
	request, _ = s.Questions(request.ID)
	assert.Equal(t, answers, request.Answers)
}

func TestQuestionWaitDoesNotSpendTheRunawayTurnAllowance(t *testing.T) {
	s, _ := newQuestionSession(t)
	s.paidBy = store.PaidByPlatform
	s.mgr.cfg.Caps.TurnSeconds = 3600
	s.interactions = nil
	s.armTurnClock()
	s.mu.Lock()
	require.NotNil(t, s.turnTimer)
	s.mu.Unlock()
	// Re-deliver a genuine dialog while a turn timer is armed.
	payload, _ := json.Marshal(QuestionRequest{ToolCallID: "t", Questions: []Question{{ID: "q", Question: "What would help?"}}})
	line, _ := json.Marshal(map[string]string{"type": "extension_ui_request", "id": "r", "method": "input", "title": questionDialogTitle, "placeholder": string(payload)})
	s.handleLine(line)
	assert.Nil(t, s.turnTimer)
	require.NoError(t, s.AnswerQuestions("r", QuestionResponse{Answers: []QuestionAnswer{{ID: "q", Text: "A list"}}}))
	assert.NotNil(t, s.turnTimer)
	s.clearTurnClock()
}

func TestQuestionClockWaitsForEveryReplyAndCannotRearmAfterSettle(t *testing.T) {
	s, _ := newQuestionSession(t)
	s.paidBy = store.PaidByPlatform
	s.mgr.cfg.Caps.TurnSeconds = 3600
	second := s.interactions["request-1"]
	second.ID = "request-2"
	s.interactions[second.ID] = second
	require.NoError(t, s.AnswerQuestions("request-1", QuestionResponse{Cancelled: true}))
	assert.Nil(t, s.turnTimer, "another question is still waiting on the person")
	s.streaming = false
	require.NoError(t, s.AnswerQuestions("request-2", QuestionResponse{Cancelled: true}))
	assert.Nil(t, s.turnTimer, "a racing final reply must not restart the clock after settle")
}

func TestAbandonedQuestionSessionStillExpires(t *testing.T) {
	m := newLimitedManager(t)
	s := createSession(t, m, 7)
	s.mu.Lock()
	s.streaming = true
	s.interactions = map[string]Interaction{"r": {ID: "r", State: InteractionPending, Blocking: true}}
	s.mu.Unlock()
	m.ReapIdleBefore(time.Now().Add(-time.Minute))
	require.NotNil(t, m.Get(7, s.ID), "a fresh question stays available")
	s.mu.Lock()
	s.lastActive = time.Now().Add(-time.Hour)
	s.mu.Unlock()
	m.ReapIdleBefore(time.Now().Add(-30 * time.Minute))
	assert.Nil(t, m.Get(7, s.ID), "a lost browser cannot strand a waiting subprocess forever")
}

func TestIdleQuestionRestart(t *testing.T) {
	for _, history := range []bool{false, true} {
		t.Run(map[bool]string{false: "first", true: "continued"}[history], func(t *testing.T) {
			m := newLimitedManager(t)
			var s *Session
			if history {
				s = resumableConversation(t, m, "conversation")
			} else {
				var err error
				s, err = m.Create(t.Context(), resumeOptions(""))
				require.NoError(t, err)
			}
			s.grant.SetStatePrivate(true)
			require.True(t, s.addInteraction(Interaction{ID: "question", Kind: InteractionQuestions, Blocking: true}))
			m.ReapIdleBefore(time.Now().Add(time.Minute))
			waitForConversationRelease(t, m, s.ID)
			stream, request, submission := m.IdleQuestion(7, s.ID)
			require.Equal(t, s.StreamID, stream)
			require.Equal(t, "question", request)
			require.Empty(t, submission)
			_, foreign, _ := m.IdleQuestion(8, s.ID)
			require.Empty(t, foreign)
			opts := resumeOptions(s.ID)
			opts.IdleQuestionStream = "stale"
			_, err := m.Create(t.Context(), opts)
			require.ErrorIs(t, err, ErrSessionLive)
			opts.IdleQuestionStream = stream
			resumed, err := m.Create(t.Context(), opts)
			require.NoError(t, err)
			require.Equal(t, s.ID, resumed.ID)
			require.NotEqual(t, s.StreamID, resumed.StreamID)
			require.Equal(t, true, *resumed.grant.StateChoice())
			if history {
				file, err := os.ReadFile(resumed.sessionFile)
				require.NoError(t, err)
				require.Equal(t, "{\"turn\":1}\n", string(file))
			}
			_, request, _ = m.IdleQuestion(7, s.ID)
			require.Empty(t, request)
		})
	}
}

func TestPausedTurnHistoryIsScopedAndStopTargetsOneStream(t *testing.T) {
	m := newLimitedManager(t)
	s := resumableConversation(t, m, "saved")
	s.RememberModifyPrompt(json.RawMessage(`{"message":"Change the title"}`), 7)
	pendingSubmission(t, s, "sub-a", SubmissionAccepted)
	questions := []Question{{ID: "format", Question: "Which format?"}}
	require.True(t, s.addInteraction(Interaction{ID: "first", Kind: InteractionQuestions, ToolCallID: "tool-a", Blocking: true, Questions: &QuestionRequest{ID: "first", Questions: questions}}))
	require.NoError(t, s.AnswerQuestions("first", QuestionResponse{Message: "A list"}))
	s.handleLine([]byte(`{"type":"tool_execution_end","toolCallId":"tool-a","result":{"details":{"jigsmith":"questions_answered","requestId":"first"}}}`))
	require.True(t, s.addInteraction(Interaction{ID: "second", Kind: InteractionQuestions, ToolCallID: "tool-b", Blocking: true, Questions: &QuestionRequest{ID: "second", Questions: questions}}))
	m.ReapIdleBefore(time.Now().Add(time.Minute))
	waitForConversationRelease(t, m, s.ID)
	require.Empty(t, m.PausedTurns(8, "artifact"))
	require.Empty(t, m.PausedTurns(7, "elsewhere"))
	require.False(t, m.ForgetIdleQuestion(8, s.ID, s.StreamID))
	require.False(t, m.ForgetIdleQuestion(7, s.ID, "replaced"))
	require.Equal(t, "second", m.IdleQuestionFor(7, s.ID, s.StreamID, "artifact", "sub-a"))
	require.Equal(t, "second", m.IdleQuestionFor(7, s.ID, s.StreamID, "", "sub-a"))
	require.Empty(t, m.IdleQuestionFor(8, s.ID, s.StreamID, "artifact", "sub-a"), "another owner cannot borrow the paused question")
	require.Empty(t, m.IdleQuestionFor(7, s.ID, "replaced", "artifact", "sub-a"), "another turn cannot borrow the paused question")
	require.Empty(t, m.IdleQuestionFor(7, s.ID, s.StreamID, "elsewhere", "sub-a"), "another artifact cannot borrow the paused question")
	require.Empty(t, m.IdleQuestionFor(7, s.ID, s.StreamID, "artifact", "sub-b"), "another submission cannot borrow the paused question")
	require.Empty(t, m.IdleQuestionFor(7, s.ID, s.StreamID, "artifact", ""), "an unscoped lookup cannot alias a plain turn")
	turn := m.PausedTurns(7, "artifact")[s.ID]
	require.NotNil(t, turn)
	require.True(t, turn.Question.Questions.Pending)
	require.Equal(t, "second", turn.Question.ID)
	require.Len(t, turn.Previous, 1)
	require.Equal(t, "A list", turn.Previous[0].Message)
	require.True(t, m.ForgetIdleQuestion(7, s.ID, s.StreamID))
	require.Empty(t, m.PausedTurns(7, "artifact"))
	_, request, submission := m.IdleQuestion(7, s.ID)
	require.Empty(t, request)
	require.Empty(t, submission)
}

func TestIdleQuestionKeepsCreationSubmissionOwnership(t *testing.T) {
	m := newLimitedManager(t)
	s := resumableConversation(t, m, "saved")
	s.RememberModifyPrompt(json.RawMessage(`{"message":"Change the title"}`), 3)
	pendingSubmission(t, s, "sub-a", SubmissionAccepted)
	require.True(t, s.addInteraction(Interaction{
		ID: "question", Kind: InteractionQuestions, ToolCallID: "tool-a", Blocking: true,
		Questions: &QuestionRequest{ID: "question", Questions: []Question{{ID: "format", Question: "Which format?"}}},
	}))
	// A later turn becoming active must not rewrite the waiter's owner.
	s.mu.Lock()
	s.activeSubmission = "sub-b"
	s.mu.Unlock()
	m.ReapIdleBefore(time.Now().Add(time.Minute))
	waitForConversationRelease(t, m, s.ID)

	stream, request, submission := m.IdleQuestion(7, s.ID)
	require.Equal(t, s.StreamID, stream)
	require.Equal(t, "question", request)
	require.Equal(t, "sub-a", submission)
	require.Equal(t, "question", m.IdleQuestionFor(7, s.ID, stream, "artifact", "sub-a"))
	require.Empty(t, m.IdleQuestionFor(7, s.ID, stream, "artifact", "sub-b"))
	require.Empty(t, m.IdleQuestionFor(7, s.ID, stream, "artifact", ""))
	turn := m.PausedTurns(7, "artifact")[s.ID]
	require.NotNil(t, turn)
	require.Equal(t, "sub-a", turn.Question.SubmissionID)
}

func TestPlainTurnPausedMarkerNeverMatchesSubmissionReconnect(t *testing.T) {
	m := newLimitedManager(t)
	s := resumableConversation(t, m, "saved")
	s.RememberModifyPrompt(json.RawMessage(`{"message":"Change the title"}`), 3)
	require.True(t, s.addInteraction(Interaction{
		ID: "plain", Kind: InteractionQuestions, Blocking: true,
		Questions: &QuestionRequest{ID: "plain", Questions: []Question{{ID: "format", Question: "Which format?"}}},
	}))
	m.ReapIdleBefore(time.Now().Add(time.Minute))
	waitForConversationRelease(t, m, s.ID)

	stream, request, submission := m.IdleQuestion(7, s.ID)
	require.Equal(t, s.StreamID, stream)
	require.Equal(t, "plain", request)
	require.Empty(t, submission)
	require.Empty(t, m.IdleQuestionFor(7, s.ID, stream, "artifact", "sub-any"))
	require.Empty(t, m.IdleQuestionFor(7, s.ID, stream, "artifact", ""))
	turn := m.PausedTurns(7, "artifact")[s.ID]
	require.NotNil(t, turn)
	require.Empty(t, turn.Question.SubmissionID)
}

func TestIdleRestartBeforeFirstSettleKeepsCommittedTheme(t *testing.T) {
	m := newLimitedManager(t)
	require.NoError(t, m.st.(*store.SQLiteStore).PutArtifact(t.Context(), &store.Artifact{
		ID: "artifact", OwnerID: 7, Title: "Counter", SourceBlobID: "body", Tier: 1,
	}))
	s, err := m.Create(t.Context(), resumeOptions(""))
	require.NoError(t, err)
	require.NoError(t, m.st.SetTranscriptThemeChoices(t.Context(), 7, "artifact", s.ID, "Counter", `[{"token":"saved","look":"grove"}]`))
	require.True(t, s.addInteraction(Interaction{ID: "question", Kind: InteractionQuestions, Blocking: true}))
	m.ReapIdleBefore(time.Now().Add(time.Minute))
	waitForConversationRelease(t, m, s.ID)
	opts := resumeOptions(s.ID)
	_, err = m.Create(t.Context(), opts)
	require.Error(t, err)
	opts.IdleQuestionStream = s.StreamID
	next, err := m.Create(t.Context(), opts)
	require.NoError(t, err)
	require.Len(t, next.committedThemes, 1)
	require.Equal(t, "saved", next.committedThemes[0].Token)
}
