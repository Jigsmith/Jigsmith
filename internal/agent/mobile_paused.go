package agent

import (
	"context"
	"encoding/json"
	"errors"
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
func (o *mobileObserver) resumed(restart *mobileRestart) *mobileObserver {
	next := o.clone()
	next.chat.Pending = nil
	next.chat.Partial = ""
	if restart != nil {
		next.begin(restart.turn, restart.reply)
	}
	return next
}

// size is roughly what keeping the paused view costs.
func (o *mobileObserver) size() int {
	view, _ := json.Marshal(o.chat)
	return len(view) + len(o.turn.message) + 128*len(o.prompts)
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
	s, chat, ok := m.mobileView(ref)
	return chat, ok && s == nil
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

// mobileView finds what serves the app's view now: a running process or a paused
// copy. One lookup covers both, so a restart cannot slip between them.
func (m *Manager) mobileView(ref MobileRef) (*Session, MobileChat, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.mobileViewLocked(ref)
}

func (m *Manager) mobileViewLocked(ref MobileRef) (*Session, MobileChat, bool) {
	if s := m.sessions[ref.SessionID]; s != nil && s.OwnerID == ref.OwnerID && s.ServesStream(ref.DeviceID, ref.StreamID) {
		s.mu.Lock()
		running := !s.closed && !s.stopping
		s.mu.Unlock()
		if running {
			return s, MobileChat{}, true
		}
	}
	if q, ok := m.pausedMobile(ref); ok {
		return nil, q.phone.chat, true
	}
	return nil, MobileChat{}, false
}

// MobileUpdates returns the app's view once it is newer than since, or after a
// bounded wait, whether or not the conversation has a process at the moment.
func (m *Manager) MobileUpdates(ctx context.Context, ref MobileRef, since uint64) (MobileChat, error) {
	waited := time.Now().Add(mobileWait)
	for {
		s, chat, ok := m.mobileView(ref)
		switch {
		case s != nil:
			live, err := s.MobileUpdates(ctx, since)
			if err == nil || ctx.Err() != nil {
				return live, err
			}
			// Its process ended. The next look says whether the question waits.
		case !ok:
			return MobileChat{}, ErrMobilePrompt
		case chat.Revision != since:
			return chat, nil
		default:
			// Little changes in a paused view, so the wait only spaces out
			// polls. After it, any view will do.
			select {
			case <-ctx.Done():
				return MobileChat{}, ctx.Err()
			case <-time.After(time.Until(waited)):
			}
			since = 0
		}
	}
}

// refreshPausedPhones makes apps read a paused view again after the artifact's
// saved-data setting changed. The caller holds m.mu.
func (m *Manager) refreshPausedPhones(owner int64, artifact string) {
	for id, q := range m.idleQuestions {
		if q.phone != nil && q.owner == owner && q.artifact == artifact {
			q.phone = q.phone.clone()
			q.phone.notify()
			m.idleQuestions[id] = q
		}
	}
}

// AnswerPausedMobile restarts the request a paused question belongs to, with
// the reply. account carries the owner's current credential; what the
// conversation is about comes from the paused copy. A failure before the reply
// is written to the agent leaves the question open for another try. held is
// checked as it is written.
func (m *Manager) AnswerPausedMobile(ctx context.Context, ref MobileRef, id string, action QuestionAction, account CreateOpts, held func() error) error {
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
	if err := held(); err != nil {
		return err
	}
	reply := &QuestionRequest{
		Questions: asked.Questions, Answers: response.Answers, Message: response.Message, Cancelled: response.Cancelled,
	}
	turn := q.phone.turn
	turn.message += "\n\n" + questionExchange(reply)
	account.ArtifactID = q.artifact
	account.MobileDeviceID, account.MobileThemes = q.phone.device, q.phone.themes
	account.ConnectionsEnabled = false
	account.ResumeSessionID, account.IdleQuestionStream = ref.SessionID, q.stream
	account.restart = &mobileRestart{turn, &TranscriptMessage{Role: "questions", Questions: reply}}
	if err := m.claimRestart(ref, q.stream); err != nil {
		return err
	}
	s, err := m.Create(ctx, account)
	if err != nil {
		if !m.endRestart(nil, ref, q.stream, true) {
			return ErrInteractionClosed
		}
		return err
	}
	// The question stays registered until the reply is sent. Stop and sign-out
	// drop it, which settles whether it may wait again. From here a phone that
	// loses its connection must not cost the person their answer.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
	defer cancel()
	admitted := false
	err = s.prompt(ctx, turn.message, nil, nil, turn.zone, true, func() error {
		// This is the process's first prompt. Stop can come before it.
		s.mu.Lock()
		stopped := s.interactionsStopped
		s.mu.Unlock()
		if stopped {
			return ErrInteractionStopping
		}
		if err := held(); err != nil {
			return err
		}
		admitted = true
		return nil
	})
	unsent := err != nil && (!admitted || errors.Is(err, errNotWritten))
	if m.endRestart(s, ref, q.stream, unsent) {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.mobile.sent(err)
	return err
}

// claimRestart gives one answer the sole right to restart the question the
// process stream left. endRestart gives it up.
func (m *Manager) claimRestart(ref MobileRef, stream string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	q, waiting := m.pausedMobile(ref)
	switch {
	case !waiting || q.stream != stream:
		return ErrInteractionClosed
	case q.restarting:
		return ErrInteractionBusy
	}
	q.restarting = true
	m.idleQuestions[ref.SessionID] = q
	return nil
}

// endRestart settles a claimed question. One whose reply was never sent waits
// again, unless the person stopped the conversation or signed out meanwhile,
// and endRestart reports true. s is the replacement process, nil if none
// started; it may have ended by itself.
func (m *Manager) endRestart(s *Session, ref MobileRef, stream string, unsent bool) bool {
	m.mu.Lock()
	q, waiting := m.pausedMobile(ref)
	waiting = waiting && q.stream == stream // not a later question of the new process
	if !waiting || !unsent {
		if waiting {
			delete(m.idleQuestions, ref.SessionID)
		}
		m.mu.Unlock()
		return false
	}
	q.restarting = false
	if s != nil {
		s.mu.Lock()
		s.markStoppingLocked()
		q.phone = q.phone.clone()
		q.phone.chat.Revision = max(q.phone.chat.Revision, s.mobile.chat.Revision) + 1 // the app has seen the restart
		s.mu.Unlock()
	}
	m.idleQuestions[ref.SessionID] = q
	m.mu.Unlock()
	if s != nil {
		s.kill()
	}
	return true
}

// StopMobile ends what the conversation is waiting for and reports whether it
// found the conversation. A running process is returned for the caller to abort
// or close. It can no longer leave a question waiting when it goes idle.
func (m *Manager) StopMobile(ref MobileRef) (running *Session, found bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	running, _, found = m.mobileViewLocked(ref)
	if _, waiting := m.pausedMobile(ref); waiting {
		delete(m.idleQuestions, ref.SessionID)
	}
	if running != nil {
		running.mu.Lock()
		running.interactionsStopped = true
		running.interactionEpoch++
		running.mu.Unlock()
	}
	return running, found
}

// forgetPausedDevice drops what a signed-out device left. The caller holds
// m.mu.
func (m *Manager) forgetPausedDevice(owner int64, device string) {
	maps.DeleteFunc(m.idleQuestions, func(_ string, q idleQuestion) bool {
		return q.phone != nil && q.owner == owner && q.phone.device == device
	})
}
