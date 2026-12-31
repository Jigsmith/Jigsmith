package agent

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/require"
)

func TestMobileObserverDoesNotStreamRawPiData(t *testing.T) {
	o := newMobileObserver(CreateOpts{MobileDeviceID: "phone"}, "", nil)
	send := func(line string) { o.observe([]byte(line)) }
	send(`{"type":"agent_start"}`)
	send(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"hidden note"}}`)
	send(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Hello "}}`)
	send(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"world"}}`)
	require.Equal(t, "Hello world", o.chat.Partial)
	send(`{"type":"message_end","message":{"role":"assistant","provider":"hidden key","content":[{"type":"text","text":"Hello world"},{"type":"toolCall","name":"set_home_widget","arguments":{"body":"hidden body"}}]}}`)
	send(`{"type":"tool_execution_end","isError":true,"result":{"errorMessage":"hidden diagnostic","renderUrl":"hidden location"}}`)
	send(`{"type":"message_end","message":{"role":"toolResult","content":[{"type":"text","text":"hidden result"}]}}`)
	send(`{"type":"jigsmith_guard_blocked","message":"hidden reason"}`)
	send(`{"type":"agent_settled"}`)
	require.Equal(t, "blocked", o.chat.Phase)
	require.Equal(t, "", o.chat.Partial)
	require.Len(t, o.chat.Messages, 2)
	require.True(t, o.chat.Messages[1].Failed)
	data, err := json.Marshal(o.chat)
	require.NoError(t, err)
	require.NotContains(t, string(data), "hidden")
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
			"old":  {ID: "old", ToolCallID: "tool", Kind: InteractionTheme, State: InteractionCancelled, Theme: &ThemeRequest{Token: "private"}, recorded: true},
			"open": {ID: "open", ToolCallID: "tool", Kind: InteractionTheme, State: InteractionCompleted, Theme: &ThemeRequest{Look: "tide", Token: "private", ToolCallID: "tool"}, order: 1},
		}
		s.recordOutcome(InteractionTheme, "tool")
		s.recordOutcome(InteractionTheme, "tool")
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

func asShown() error { return nil }

func pausedPhone(t *testing.T, m *Manager) (*Session, MobileRef) {
	t.Helper()
	s, err := m.Create(t.Context(), CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k", MobileDeviceID: "phone"})
	require.NoError(t, err)
	questions := []Question{{ID: "format", Question: "Which format?", Options: []QuestionOption{{Label: "List", Description: "One per line"}}}}
	s.mu.Lock()
	s.mobile.begin(mobileTurn{"Plan my meals", "UTC"}, nil)
	s.mu.Unlock()
	require.True(t, s.addInteraction(Interaction{ID: "first", Kind: InteractionQuestions, ToolCallID: "a", Blocking: true, Questions: &QuestionRequest{ID: "first", Questions: questions}}))
	require.NoError(t, s.AnswerQuestions(t.Context(), "first", QuestionResponse{Answers: []QuestionAnswer{{ID: "format", Selected: []string{"List"}}}}))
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
		_, found := m.StopMobile(other)
		require.False(t, found)
	}

	account := CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k"}
	answer := QuestionAction{Revision: paused.Pending.Revision, Action: "message", Response: QuestionResponse{Message: "Your choice"}}
	require.ErrorIs(t, m.AnswerPausedMobile(t.Context(), ref, "first", answer, account, asShown), ErrInteractionClosed)
	stale := answer
	stale.Revision++
	require.ErrorIs(t, m.AnswerPausedMobile(t.Context(), ref, "second", stale, account, asShown), ErrInteractionStale)
	require.ErrorIs(t, m.AnswerPausedMobile(t.Context(), ref, "second", QuestionAction{Revision: answer.Revision, Action: "answer"}, account, asShown), ErrInvalidAnswer)
	account.Provider = "missing"
	require.Error(t, m.AnswerPausedMobile(t.Context(), ref, "second", answer, account, asShown))
	_, waiting := m.MobilePaused(ref)
	require.True(t, waiting, "a restart that never began keeps the question")

	_, found := m.StopMobile(ref)
	require.True(t, found)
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
			CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k", ConnectionsEnabled: true}, asShown)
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
	require.True(t, m.Get(7, s.ID) == next, "a lost connection does not end the restart")
	next.kill()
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

func TestRevokingAPhoneEndsTheWorkItsPagesStarted(t *testing.T) {
	m := newLimitedManager(t)
	s, err := m.Create(t.Context(), CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k", PageDeviceID: "phone"})
	require.NoError(t, err)
	require.False(t, s.OnAnyDevice(), "a page runs a browser's conversation")
	m.CloseDevice(8, "phone")
	m.CloseDevice(7, "tablet")
	m.CloseDevice(7, "")
	require.NotNil(t, m.Get(7, s.ID))
	m.CloseDevice(7, "phone")
	waitForConversationRelease(t, m, s.ID)
}

func TestRevokingAPhoneWhileItsWorkStartsRefusesIt(t *testing.T) {
	m := newLimitedManager(t)
	m.CloseDevice(7, "phone")
	for _, opts := range []CreateOpts{{PageDeviceID: "phone"}, {MobileDeviceID: "phone"}} {
		opts.OwnerID, opts.Provider, opts.APIKey = 7, "anthropic", "k"
		_, err := m.Create(t.Context(), opts)
		require.ErrorIs(t, err, ErrDeviceEnded)
	}
	require.Empty(t, m.sessions)
}

func TestRevokingAPhoneEndsTheTurnItAskedABrowserConversationFor(t *testing.T) {
	m := newLimitedManager(t)
	s, err := m.Create(t.Context(), CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k"})
	require.NoError(t, err)
	ask := func(device string) {
		// This agent takes a prompt and never answers.
		ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
		defer cancel()
		require.ErrorIs(t, s.Prompt(WithPageDevice(ctx, device), "Make it blue", nil, nil, ""), context.DeadlineExceeded)
		require.Equal(t, device, s.grant.Device())
	}
	ask("phone")
	ask("") // the browser took the conversation back
	m.CloseDevice(7, "phone")
	require.NotNil(t, m.Get(7, s.ID))
	require.ErrorIs(t, s.Prompt(WithPageDevice(t.Context(), "phone"), "Make it red", nil, nil, ""), ErrDeviceEnded)
	ask("tablet")
	m.CloseDevice(7, "tablet")
	waitForConversationRelease(t, m, s.ID)
}

// refusingPi reads a prompt and declines it, once meanwhile has run.
type refusingPi struct {
	io.WriteCloser
	s         *Session
	meanwhile func()
}

func (p refusingPi) Write(line []byte) (int, error) {
	var cmd struct{ ID string }
	if err := json.Unmarshal(line, &cmd); err != nil {
		return 0, err
	}
	p.meanwhile()
	p.s.mu.Lock()
	defer p.s.mu.Unlock()
	p.s.pending[cmd.ID] <- rpcResponse{line: []byte(`{"success":false,"error":"busy"}`)}
	return len(line), nil
}

// A prompt the agent did not take leaves the running turn with its device.
func TestARefusedPromptLeavesTheTurnToItsDevice(t *testing.T) {
	for name, c := range map[string]struct {
		refuse func(*Session)
		ends   bool
	}{
		"stopping":     {refuse: func(s *Session) { s.aborting = true }},
		"pi declines":  {refuse: func(s *Session) { s.stdin = refusingPi{s.stdin, s, func() {}} }},
		"not written":  {refuse: func(s *Session) { s.stdin = closedPipe{s.stdin} }},
		"device ended": {refuse: func(s *Session) { s.stdin = refusingPi{s.stdin, s, func() { s.mgr.CloseDevice(7, "phone") }} }, ends: true},
	} {
		t.Run(name, func(t *testing.T) {
			m := newLimitedManager(t)
			s, err := m.Create(t.Context(), CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k", PageDeviceID: "phone"})
			require.NoError(t, err)
			c.refuse(s)
			require.Error(t, s.Prompt(WithPageDevice(t.Context(), ""), "Make it blue", nil, nil, ""))
			require.Equal(t, "phone", s.grant.Device())
			if !c.ends {
				require.NotNil(t, m.Get(7, s.ID))
				m.CloseDevice(7, "phone")
			}
			waitForConversationRelease(t, m, s.ID)
		})
	}
}

// Answering a question starts work again, as a prompt does.
func TestAnsweringFromAPhoneMakesTheTurnItsWork(t *testing.T) {
	m := newLimitedManager(t)
	s, err := m.Create(t.Context(), CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k"})
	require.NoError(t, err)
	ask := func(id string) {
		require.True(t, s.addInteraction(Interaction{ID: id, ToolCallID: id, Kind: InteractionQuestions, Blocking: true,
			Questions: &QuestionRequest{ID: id, Questions: []Question{{ID: "color", Question: "Which color?"}}}}))
	}
	answer := func(device, id string) error {
		return s.RespondQuestions(WithPageDevice(t.Context(), device), id,
			QuestionAction{Revision: 1, Action: "message", Response: QuestionResponse{Message: "Blue"}})
	}
	ask("first")
	m.CloseDevice(7, "phone")
	require.ErrorIs(t, answer("phone", "first"), ErrDeviceEnded)
	require.Empty(t, s.grant.Device())
	require.NoError(t, answer("tablet", "first"), "the question still waits")
	require.Equal(t, "tablet", s.grant.Device())
	m.CloseDevice(7, "tablet")
	waitForConversationRelease(t, m, s.ID)
}

// restartHook runs while a replacement process is being prepared.
type restartHook struct {
	agentStore
	during func()
}

func (h restartHook) GetTranscript(ctx context.Context, owner int64, artifact, session string) (*store.Transcript, error) {
	h.during()
	return h.agentStore.GetTranscript(ctx, owner, artifact, session)
}

func TestStoppingWhileAPhoneQuestionRestartsEndsIt(t *testing.T) {
	for name, stop := range map[string]func(*Manager, MobileRef){
		"stop":     func(m *Manager, ref MobileRef) { m.StopMobile(ref) },
		"sign out": func(m *Manager, _ MobileRef) { m.CloseDevice(7, "phone") },
	} {
		t.Run(name, func(t *testing.T) {
			m := newLimitedManager(t)
			s, ref := pausedPhone(t, m)
			m.ReapIdleBefore(time.Now().Add(time.Minute))
			waitForConversationRelease(t, m, s.ID)
			m.st = restartHook{m.st, func() { stop(m, ref) }}
			err := m.AnswerPausedMobile(t.Context(), ref, "second", QuestionAction{Revision: 1, Action: "skip"},
				CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k"}, asShown)
			require.ErrorIs(t, err, ErrInteractionClosed)
			require.Nil(t, m.Get(7, s.ID), "the replacement must not outlive the stop")
			_, waiting := m.MobilePaused(ref)
			require.False(t, waiting)
		})
	}
}

func TestPhoneQuestionWaitsAgainWhenItsReplyIsNotSent(t *testing.T) {
	m := newLimitedManager(t)
	s, ref := pausedPhone(t, m)
	m.ReapIdleBefore(time.Now().Add(time.Minute))
	// answer runs during as the reply is about to be written.
	answer := func(during func(next *Session) error) error {
		waitForConversationRelease(t, m, s.ID)
		checks := 0
		return m.AnswerPausedMobile(t.Context(), ref, "second", QuestionAction{Revision: 1, Action: "skip"},
			CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k"}, func() error {
				if checks++; checks == 1 {
					return nil
				}
				return during(m.Get(7, s.ID))
			})
	}
	for name, fail := range map[string]func(next *Session) error{
		"refused":           func(*Session) error { return ErrPrivacyChanged },
		"nothing written":   func(next *Session) error { return next.stdin.Close() },
		"nothing published": func(next *Session) error { return os.RemoveAll(next.workDir) },
		"process died": func(next *Session) error {
			_ = next.cmd.Process.Kill()
			waitForConversationRelease(t, m, s.ID)
			chat, err := m.MobileUpdates(t.Context(), ref, 0)
			require.NoError(t, err, "the app must not see the conversation end")
			require.NotNil(t, chat.Pending)
			require.ErrorIs(t, m.AnswerPausedMobile(t.Context(), ref, "second", QuestionAction{Revision: 1, Action: "skip"},
				CreateOpts{OwnerID: 7, Provider: "anthropic", APIKey: "k"}, asShown), ErrInteractionBusy, "one answer at a time")
			return next.stdin.Close()
		},
	} {
		before, waiting := m.MobilePaused(ref)
		require.True(t, waiting, name)
		require.Error(t, answer(fail), name)
		after, waiting := m.MobilePaused(ref)
		require.True(t, waiting, name)
		require.Greater(t, after.Revision, before.Revision, "the app may already show the restart")
		after.Revision = before.Revision
		require.Equal(t, before, after)
	}

	// A reply that may have arrived is never sent twice.
	m.mu.Lock()
	q := m.idleQuestions[s.ID]
	m.mu.Unlock()
	require.Error(t, answer(func(next *Session) error {
		next.stdin = brokenPipe{next.stdin}
		return nil
	}))
	_, waiting := m.MobilePaused(ref)
	require.False(t, waiting)
	waitForConversationRelease(t, m, s.ID)
	m.mu.Lock()
	m.idleQuestions[s.ID] = q
	m.mu.Unlock()

	// Stop and sign-out during the same window are final, even once the
	// process is gone.
	for _, gone := range []bool{false, true} {
		for name, stop := range map[string]func(){
			"stop": func() {
				running, found := m.StopMobile(ref)
				require.True(t, found)
				require.Equal(t, gone, running == nil, "a running process still has to be stopped")
			},
			"sign out": func() { m.CloseDevice(7, "phone") },
		} {
			require.Error(t, answer(func(next *Session) error {
				if gone {
					_ = next.cmd.Process.Kill()
					waitForConversationRelease(t, m, s.ID)
				}
				stop()
				return ErrPrivacyChanged
			}), name)
			_, waiting := m.MobilePaused(ref)
			require.False(t, waiting, name)
			if next := m.Get(7, s.ID); next != nil {
				next.kill()
			}
			waitForConversationRelease(t, m, s.ID)
			m.mu.Lock()
			m.idleQuestions[s.ID] = q // for the next case
			m.mu.Unlock()
			delete(m.devices.gone, "phone")
		}
	}
}

// closedPipe takes nothing.
type closedPipe struct{ io.WriteCloser }

func (closedPipe) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

// brokenPipe fails partway through a write.
type brokenPipe struct{ io.WriteCloser }

func (brokenPipe) Write([]byte) (int, error) { return 1, io.ErrClosedPipe }

// promptPi answers a write before the writer returns from it.
type promptPi struct {
	io.WriteCloser
	answer func()
}

func (p promptPi) Write(line []byte) (int, error) {
	p.answer()
	return len(line), nil
}

// Pi can finish the tool before the reply's writer notes that it was sent.
func TestReplyDeliveredBeforeItIsNoted(t *testing.T) {
	for name, c := range map[string]struct {
		action  QuestionAction
		details string
		check   func(*QuestionRequest) bool
	}{
		"message": {
			QuestionAction{Revision: 1, Action: "message", Response: QuestionResponse{Message: "A table"}},
			`"requestId":"second","answers":[],"message":"A table","cancelled":false`,
			func(q *QuestionRequest) bool { return q.Message == "A table" && !q.Cancelled },
		},
		"skip": {
			QuestionAction{Revision: 1, Action: "skip"}, `"answers":[],"message":"","cancelled":true`,
			func(q *QuestionRequest) bool { return q.Cancelled && !q.Expired },
		},
	} {
		t.Run(name, func(t *testing.T) {
			m := newLimitedManager(t)
			s, ref := pausedPhone(t, m)
			s.stdin = promptPi{s.stdin, func() {
				s.handleLine([]byte(`{"type":"tool_execution_end","toolCallId":"b","result":{"details":{"jigsmith":"questions_answered","expired":false,` + c.details + `}}}`))
			}}
			require.NoError(t, s.RespondQuestions(t.Context(), "second", c.action), "the reply was delivered")
			require.Equal(t, []string{"first", "second"}, s.historyReplies)
			chat, err := m.MobileUpdates(t.Context(), ref, 0)
			require.NoError(t, err)
			require.True(t, c.check(chat.Messages[len(chat.Messages)-1].Questions))
		})
	}

	// A tool that was interrupted never received it.
	m := newLimitedManager(t)
	s, _ := pausedPhone(t, m)
	s.stdin = promptPi{s.stdin, func() {
		s.handleLine([]byte(`{"type":"tool_execution_end","toolCallId":"b","result":{"details":{"jigsmith":"questions_answered","cancelled":true,"expired":true}}}`))
	}}
	require.ErrorIs(t, s.RespondQuestions(t.Context(), "second", QuestionAction{Revision: 1, Action: "skip"}), ErrInteractionClosed)
	require.Equal(t, []string{"first"}, s.historyReplies)
}

func TestStoppedPhoneQuestionDoesNotWait(t *testing.T) {
	m := newLimitedManager(t)
	s, ref := pausedPhone(t, m)
	running, _ := m.StopMobile(ref)
	require.Same(t, s, running)
	m.ReapIdleBefore(time.Now().Add(time.Minute)) // before the caller can abort it
	_, waiting := m.MobilePaused(ref)
	require.False(t, waiting)
}

func TestPhoneShowsTheEarliestCard(t *testing.T) {
	m := newLimitedManager(t)
	s, _ := pausedPhone(t, m)
	require.True(t, s.addInteraction(Interaction{ID: "theme", Kind: InteractionTheme, ToolCallID: "c", Blocking: true, Theme: &ThemeRequest{}}))
	require.True(t, s.addInteraction(Interaction{ID: "last", Kind: InteractionQuestions, ToolCallID: "d", Blocking: true, Questions: &QuestionRequest{}}))
	shown := func() MobileChat {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.mobileChatLocked()
	}
	for range 50 {
		require.Equal(t, "second", shown().Pending.ID)
	}
	s.expireInteractions("b")
	for range 50 {
		chat := shown()
		require.Nil(t, chat.Pending)
		require.Equal(t, "theme", chat.Theme.ID)
	}
}

// Pi resolves a skipped card without any value, so its result names no request.
func TestSkippedQuestionsAreRecorded(t *testing.T) {
	m := newLimitedManager(t)
	s, ref := pausedPhone(t, m)
	require.NoError(t, s.RespondQuestions(t.Context(), "second", QuestionAction{Revision: 1, Action: "skip"}))
	s.handleLine([]byte(`{"type":"tool_execution_end","toolCallId":"b","result":{"details":{"jigsmith":"questions_answered","cancelled":true}}}`))
	require.Equal(t, []string{"first", "second"}, s.historyReplies)
	chat, err := m.MobileUpdates(t.Context(), ref, 0)
	require.NoError(t, err)
	require.True(t, chat.Messages[len(chat.Messages)-1].Questions.Cancelled)
}

func TestPausedPhonesShareTheMemoryLimit(t *testing.T) {
	m := newLimitedManager(t)
	phone := func(id string, age time.Duration, size int) {
		m.holdQuestion(id, idleQuestion{stream: id, until: time.Now().Add(time.Hour - age), phone: &mobileObserver{turn: mobileTurn{message: strings.Repeat("a", size)}}})
	}
	phone("oldest", 3*time.Minute, maxPausedBytes/2)
	m.holdQuestion("browser", idleQuestion{stream: "browser", until: time.Now().Add(time.Hour - 2*time.Minute), turn: &PausedTurn{size: maxPausedBytes / 4}})
	phone("newer", time.Minute, maxPausedBytes/8)
	phone("newest", 0, maxPausedBytes*3/4)
	require.NotContains(t, m.idleQuestions, "oldest")
	require.Nil(t, m.idleQuestions["browser"].turn, "a tab can still answer from its own copy")
	require.Contains(t, m.idleQuestions, "newer")
	require.Contains(t, m.idleQuestions, "newest")

	s, _ := pausedPhone(t, m)
	s.mu.Lock()
	s.mobile.turn.message = strings.Repeat("a", maxRestartBytes+1)
	s.mu.Unlock()
	m.ReapIdleBefore(time.Now().Add(time.Minute))
	require.NotContains(t, m.idleQuestions, s.ID)
}

func TestSavedDataSettingReachesPausedPhones(t *testing.T) {
	m := newLimitedManager(t)
	m.holdQuestion("chat", idleQuestion{owner: 7, artifact: "tool", until: time.Now().Add(time.Hour), phone: &mobileObserver{chat: MobileChat{Revision: 4}}})
	private := func() (bool, error) { return true, nil }
	m.ArtifactStatePrivateChanged(8, "tool", private)
	m.ArtifactStatePrivateChanged(7, "other", private)
	require.EqualValues(t, 4, m.idleQuestions["chat"].phone.chat.Revision)
	m.ArtifactStatePrivateChanged(7, "tool", private)
	require.EqualValues(t, 5, m.idleQuestions["chat"].phone.chat.Revision)
}
