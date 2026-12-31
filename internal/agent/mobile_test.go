package agent

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/stretchr/testify/require"
)

func TestMobileObserverDoesNotStreamRawPiData(t *testing.T) {
	o := newMobileObserver(CreateOpts{MobileDeviceID: "phone"}, "", nil)
	send := func(line string) { o.observe([]byte(line)) }
	send(`{"type":"agent_start"}`)
	send(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"private note"}}`)
	send(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Hello "}}`)
	send(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"world"}}`)
	require.Equal(t, "Hello world", o.chat.Partial)
	send(`{"type":"message_end","message":{"role":"assistant","provider":"private key","content":[{"type":"text","text":"Hello world"},{"type":"toolCall","name":"set_home_widget","arguments":{"body":"private body"}}]}}`)
	send(`{"type":"tool_execution_end","isError":true,"result":{"errorMessage":"private diagnostic","renderUrl":"private location"}}`)
	send(`{"type":"message_end","message":{"role":"toolResult","content":[{"type":"text","text":"private result"}]}}`)
	send(`{"type":"jigsmith_guard_blocked","message":"private reason"}`)
	send(`{"type":"agent_settled"}`)
	require.Equal(t, "blocked", o.chat.Phase)
	require.Equal(t, "", o.chat.Partial)
	require.Len(t, o.chat.Messages, 2)
	require.True(t, o.chat.Messages[1].Failed)
	data, err := json.Marshal(o.chat)
	require.NoError(t, err)
	require.NotContains(t, string(data), "private")
	require.NotContains(t, string(data), "tool_execution")
	require.Nil(t, newMobileObserver(CreateOpts{}, "", nil))
}

func TestMobileObserverBoundsAndReplaces(t *testing.T) {
	o := newMobileObserver(CreateOpts{MobileDeviceID: "app"}, "", nil)
	for range 500 {
		o.add(TranscriptMessage{Role: "assistant", Text: strings.Repeat("水🍏", 3000)})
	}
	require.True(t, o.chat.Omitted)
	require.Less(t, len(o.chat.Messages), 7)
	for _, m := range o.chat.Messages {
		require.True(t, utf8.ValidString(m.Text))
	}
	before := o.chat.Revision
	o.wake = make(chan struct{})
	wake := o.wake
	o.observe([]byte(`{"type":"jigsmith_home_widget_saved","artifactId":"untrusted"}`))
	require.Greater(t, o.chat.Revision, before)
	require.Empty(t, o.chat.ArtifactID)
	require.Equal(t, uint64(1), o.chat.HomeSaved)
	select {
	case <-wake:
	default:
		t.Fatal("snapshot reader did not wake")
	}
}

func TestMobileObserverShowsOutcomesOnce(t *testing.T) {
	for _, themes := range []bool{true, false} {
		s := &Session{mobile: newMobileObserver(CreateOpts{MobileDeviceID: "phone", MobileThemes: themes}, "view", nil)}
		s.interactions = map[string]Interaction{
			"old":  {ID: "old", ToolCallID: "tool", Kind: InteractionTheme, State: InteractionCancelled, Theme: &ThemeRequest{Token: "private"}, onPhone: true},
			"open": {ID: "open", ToolCallID: "tool", Kind: InteractionTheme, State: InteractionCompleted, Theme: &ThemeRequest{Look: "tide", Token: "private", ToolCallID: "tool"}},
		}
		s.showThemeOnPhone("tool")
		s.showThemeOnPhone("tool")
		if !themes {
			require.Empty(t, s.mobile.chat.Messages, "an older app cannot read a theme row")
			continue
		}
		require.Len(t, s.mobile.chat.Messages, 1)
		require.Equal(t, &ThemeRequest{Look: "tide"}, s.mobile.chat.Messages[0].Theme)
	}

	o := newMobileObserver(CreateOpts{MobileDeviceID: "phone"}, "view", nil)
	o.settled(Interaction{State: InteractionCompleted, Questions: &QuestionRequest{
		ID: "request", ToolCallID: "tool",
		Questions: []Question{{ID: "q", Question: strings.Repeat("水", 2000), Options: []QuestionOption{{Label: "Not picked"}}}},
		Answers:   []QuestionAnswer{{ID: "q", Text: strings.Repeat("水", 8000)}},
	}})
	row := o.chat.Messages[0]
	require.Equal(t, "questions", row.Role)
	require.Empty(t, row.Questions.ToolCallID+row.Questions.ID)
	require.Empty(t, row.Questions.Questions[0].Options)
	require.Less(t, row.size(), 10<<10)
}

func pausedPhone(t *testing.T, m *Manager) (*Session, MobileRef) {
	t.Helper()
	s, err := m.Create(t.Context(), CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k", MobileDeviceID: "phone"})
	require.NoError(t, err)
	questions := []Question{{ID: "format", Question: "Which format?", Options: []QuestionOption{{Label: "List", Description: "One per line"}}}}
	s.mu.Lock()
	s.mobile.begin(mobileTurn{"Plan my meals", "UTC"}, nil)
	s.mu.Unlock()
	require.True(t, s.addInteraction(Interaction{ID: "first", Kind: InteractionQuestions, ToolCallID: "a", Blocking: true, Questions: &QuestionRequest{ID: "first", Questions: questions}}))
	require.NoError(t, s.AnswerQuestions("first", QuestionResponse{Answers: []QuestionAnswer{{ID: "format", Selected: []string{"List"}}}}))
	s.handleLine([]byte(`{"type":"tool_execution_end","toolCallId":"a","result":{"details":{"jigsmith":"questions_answered","requestId":"first"}}}`))
	require.True(t, s.addInteraction(Interaction{ID: "second", Kind: InteractionQuestions, ToolCallID: "b", Blocking: true, Questions: &QuestionRequest{ID: "second", Questions: questions}}))
	return s, s.MobileRef()
}

func TestPhoneQuestionOutlivesItsProcess(t *testing.T) {
	m := newLimitedManager(t)
	s, ref := pausedPhone(t, m)
	live, err := m.MobileUpdates(t.Context(), ref, 0)
	require.NoError(t, err)
	require.Equal(t, "questions", live.Messages[0].Role)

	m.ReapIdleBefore(time.Now().Add(time.Minute))
	waitForConversationRelease(t, m, s.ID)
	paused, err := m.MobileUpdates(t.Context(), ref, 0)
	require.NoError(t, err)
	require.Equal(t, live, paused, "the app cannot tell that the process ended")

	// Neither a browser, another device nor another account sees it.
	stream, _ := m.IdleQuestion(7, s.ID)
	require.Empty(t, stream)
	for _, other := range []MobileRef{
		{OwnerID: 7, DeviceID: "tablet", SessionID: s.ID, StreamID: ref.StreamID},
		{OwnerID: 8, DeviceID: "phone", SessionID: s.ID, StreamID: ref.StreamID},
		{OwnerID: 7, DeviceID: "phone", SessionID: s.ID, StreamID: "other"},
		{OwnerID: 7, SessionID: s.ID, StreamID: ref.StreamID},
	} {
		_, err = m.MobileUpdates(t.Context(), other, 0)
		require.ErrorIs(t, err, ErrMobilePrompt)
		require.False(t, m.ForgetPausedMobile(other))
	}

	account := CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k"}
	answer := QuestionAction{Revision: paused.Pending.Revision, Action: "message", Response: QuestionResponse{Message: "Your choice"}}
	require.ErrorIs(t, m.AnswerPausedMobile(t.Context(), ref, "first", answer, account), ErrInteractionClosed)
	stale := answer
	stale.Revision++
	require.ErrorIs(t, m.AnswerPausedMobile(t.Context(), ref, "second", stale, account), ErrInteractionStale)
	require.ErrorIs(t, m.AnswerPausedMobile(t.Context(), ref, "second", QuestionAction{Revision: answer.Revision, Action: "answer"}, account), ErrInvalidAnswer)
	account.Provider = "missing"
	require.Error(t, m.AnswerPausedMobile(t.Context(), ref, "second", answer, account))
	_, waiting := m.MobilePaused(ref)
	require.True(t, waiting, "a restart that never began keeps the question")

	require.True(t, m.ForgetPausedMobile(ref))
	_, err = m.MobileUpdates(t.Context(), ref, 0)
	require.ErrorIs(t, err, ErrMobilePrompt)
}

func TestPhoneQuestionRestartRepeatsTheRequest(t *testing.T) {
	m := newLimitedManager(t)
	s, ref := pausedPhone(t, m)
	m.ReapIdleBefore(time.Now().Add(time.Minute))
	waitForConversationRelease(t, m, s.ID)
	paused, _ := m.MobilePaused(ref)

	// The stand-in process never replies, so the restart is cut short by its
	// caller; what it was asked and what the app shows are already settled.
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error)
	go func() {
		done <- m.AnswerPausedMobile(ctx, ref, "second", QuestionAction{Revision: paused.Pending.Revision, Action: "skip"},
			CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k", ConnectionsEnabled: true})
	}()
	var next *Session
	require.Eventually(t, func() bool {
		next = m.Get(7, s.ID)
		if next == nil {
			return false
		}
		next.mu.Lock()
		defer next.mu.Unlock()
		return next.mobile.chat.Phase == "sending" && next.mobile.reply != nil
	}, 3*time.Second, time.Millisecond)
	require.NotEqual(t, s.StreamID, next.StreamID)
	require.Equal(t, ref, next.MobileRef())
	next.mu.Lock()
	require.Equal(t, "Plan my meals\n\nJigsmith asked “Which format?”\nList\nOne per line\n\nJigsmith asked “Which format?”\nQuestions skipped. No answers were sent.", next.mobile.turn.message)
	next.mobile.observe([]byte(`{"type":"message_end","message":{"role":"user","content":"Plan my meals and everything repeated"}}`))
	shown := next.mobile.chat.Messages
	next.mu.Unlock()
	require.True(t, shown[len(shown)-1].Questions.Cancelled)
	chat, err := m.MobileUpdates(t.Context(), ref, 0)
	require.NoError(t, err)
	require.Greater(t, chat.Revision, paused.Revision)
	require.Nil(t, chat.Pending)
	cancel()
	require.Error(t, <-done)
}

func TestSigningOutForgetsPausedPhoneQuestions(t *testing.T) {
	m := newLimitedManager(t)
	s, ref := pausedPhone(t, m)
	m.ReapIdleBefore(time.Now().Add(time.Minute))
	waitForConversationRelease(t, m, s.ID)
	m.CloseDevice(8, "phone")
	m.CloseDevice(7, "tablet")
	_, waiting := m.MobilePaused(ref)
	require.True(t, waiting)
	m.CloseDevice(7, "phone")
	_, waiting = m.MobilePaused(ref)
	require.False(t, waiting)
}
