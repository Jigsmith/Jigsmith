package agent

import (
	"context"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/momja/Jigsmith/internal/messages"
)

// A phone's conversation survives the idle limit while a question waits. The
// server keeps the app's view and the request behind it, answers polls from
// that copy, and restarts the request when the reply arrives. The app sees one
// uninterrupted conversation: the same stream, revisions and question.

// MobileRef names a conversation as one device reads it.
type MobileRef struct {
	OwnerID                       int64
	DeviceID, SessionID, StreamID string
}

func (o *mobileObserver) clone() *mobileObserver {
	copy := *o
	copy.wake = nil
	copy.prompts = maps.Clone(o.prompts)
	copy.chat.Messages = slices.Clone(o.chat.Messages)
	return &copy
}

// pausedPhone copies the app's view with its question still open, and folds
// the replies already given into the request a restart repeats. The caller
// holds mu.
func (s *Session) pausedPhone() *mobileObserver {
	if s.mobile == nil {
		return nil
	}
	phone := s.mobile.clone()
	phone.chat = s.mobileChatLocked()
	parts := []string{phone.turn.message}
	for _, id := range s.historyReplies {
		if reply := s.interactions[id].Questions; reply != nil {
			parts = append(parts, questionExchange(reply))
		}
	}
	phone.turn.message = strings.Join(parts, "\n\n")
	return phone
}

// resumed is the view a replacement process continues from.
func (o *mobileObserver) resumed() *mobileObserver {
	next := o.clone()
	next.chat.Pending = nil
	next.chat.Partial = ""
	return next
}

// questionExchange restates questions and the reply to them for a model that
// never saw the original call finish.
func questionExchange(request *QuestionRequest) string {
	asked := func(q Question) string {
		return messages.Text(messages.EnglishUS, "server.agent.pausedQuestion.asked", "question", q.Question)
	}
	var lines []string
	if request.Message != "" || len(request.Answers) == 0 {
		for _, q := range request.Questions {
			lines = append(lines, asked(q))
		}
		if request.Message != "" {
			return strings.Join(append(lines, request.Message), "\n")
		}
		return strings.Join(append(lines, messages.Text(messages.EnglishUS, "server.agent.pausedQuestion.skipped")), "\n")
	}
	for i, answer := range request.Answers {
		if i > 0 {
			lines = append(lines, "")
		}
		q := request.Questions[i] // validateAnswers keeps them in order
		lines = append(lines, asked(q))
		for _, label := range answer.Selected {
			lines = append(lines, label)
			for _, option := range q.Options {
				if option.Label == label && option.Description != "" {
					lines = append(lines, option.Description)
				}
			}
		}
		if answer.Text != "" {
			lines = append(lines, answer.Text)
		}
	}
	return strings.Join(lines, "\n")
}

// pausedMobile finds the question this device left waiting. The caller holds
// m.mu.
func (m *Manager) pausedMobile(ref MobileRef) (idleQuestion, bool) {
	q, ok := m.idleQuestions[ref.SessionID]
	return q, ok && ref.DeviceID != "" && q.device() == ref.DeviceID && q.owner == ref.OwnerID &&
		q.phone.stream == ref.StreamID && time.Now().Before(q.until)
}

// MobilePaused returns the app's view of a conversation that is waiting for an
// answer without a process.
func (m *Manager) MobilePaused(ref MobileRef) (MobileChat, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	q, ok := m.pausedMobile(ref)
	if !ok {
		return MobileChat{}, false
	}
	return q.phone.chat, true
}

// PausedMobileRef finds the view a device left waiting in a conversation, for
// an app that kept only the conversation's ID.
func (m *Manager) PausedMobileRef(owner int64, device, session string) (MobileRef, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	ref := MobileRef{OwnerID: owner, DeviceID: device, SessionID: session}
	if phone := m.idleQuestions[session].phone; phone != nil {
		ref.StreamID = phone.stream
	}
	_, ok := m.pausedMobile(ref)
	return ref, ok
}

// MobileUpdates returns the app's view once it is newer than since, or after a
// bounded wait, whether or not the conversation has a process at the moment.
func (m *Manager) MobileUpdates(ctx context.Context, ref MobileRef, since uint64) (MobileChat, error) {
	if s := m.Get(ref.OwnerID, ref.SessionID); s != nil && s.ServesStream(ref.DeviceID, ref.StreamID) {
		chat, err := s.MobileUpdates(ctx, since)
		if err == nil || ctx.Err() != nil {
			return chat, err
		}
	}
	chat, ok := m.MobilePaused(ref)
	if !ok {
		return MobileChat{}, ErrMobilePrompt
	}
	if chat.Revision == since {
		// Only this device can change a paused view, so there is nothing to
		// wake for. The wait only spaces out its polls.
		select {
		case <-ctx.Done():
			return MobileChat{}, ctx.Err()
		case <-time.After(mobileWait):
		}
	}
	return chat, nil
}

// AnswerPausedMobile restarts the request a paused question belongs to, with
// the reply. account carries the owner's current credential; what the
// conversation is about comes from the paused copy. Until the replacement
// starts, a failure leaves the question open for another try.
func (m *Manager) AnswerPausedMobile(ctx context.Context, ref MobileRef, id string, action QuestionAction, account CreateOpts) error {
	m.mu.Lock()
	q, ok := m.pausedMobile(ref)
	m.mu.Unlock()
	if !ok || q.request != id {
		return ErrInteractionClosed
	}
	asked := q.phone.chat.Pending
	if action.Revision != asked.Revision {
		return ErrInteractionStale
	}
	response, err := action.checked(asked.Questions)
	if err != nil {
		return err
	}
	account.ArtifactID = q.artifact
	account.MobileDeviceID, account.MobileThemes = q.phone.device, q.phone.themes
	account.ConnectionsEnabled = false
	account.ResumeSessionID, account.IdleQuestionStream = ref.SessionID, q.stream
	s, err := m.Create(ctx, account)
	if err != nil {
		return err
	}
	reply := &QuestionRequest{
		Questions: asked.Questions, Answers: response.Answers, Message: response.Message, Cancelled: response.Cancelled,
	}
	turn := q.phone.turn
	turn.message += "\n\n" + questionExchange(reply)
	s.mu.Lock()
	s.mobile.begin(turn, &TranscriptMessage{Role: "questions", Questions: reply})
	s.mu.Unlock()
	err = s.PromptIdle(ctx, turn.message, nil, nil, turn.zone)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.mobile.sent(err)
	return err
}

// ForgetPausedMobile ends a paused conversation the person stopped.
func (m *Manager) ForgetPausedMobile(ref MobileRef) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.pausedMobile(ref)
	if ok {
		delete(m.idleQuestions, ref.SessionID)
	}
	return ok
}

// forgetPausedDevice drops what a signed-out device left. The caller holds
// m.mu.
func (m *Manager) forgetPausedDevice(owner int64, device string) {
	maps.DeleteFunc(m.idleQuestions, func(_ string, q idleQuestion) bool {
		return q.phone != nil && q.owner == owner && q.phone.device == device
	})
}
