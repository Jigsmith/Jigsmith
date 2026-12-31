package agent

import (
	"encoding/json"
	"sort"
	"time"

	"github.com/momja/Jigsmith/internal/store"
)

// The restart marker outlives its optional History snapshot.
type idleQuestion struct {
	turn                      *PausedTurn
	owner                     int64
	artifact, stream, request string
	private                   *bool
	until                     time.Time
	// phone is the app's view of the conversation, nil for a browser's.
	phone *mobileObserver
}

func (q idleQuestion) device() string {
	if q.phone == nil {
		return ""
	}
	return q.phone.device
}

func (q idleQuestion) matches(opts CreateOpts) bool {
	return q.stream == opts.IdleQuestionStream && q.owner == opts.OwnerID &&
		q.artifact == opts.ArtifactID && time.Now().Before(q.until) && q.device() == opts.MobileDeviceID
}

// Called under both manager and session locks. Never replay an approval or a
// reply that may already have reached the tool.
func (m *Manager) rememberQuestion(s *Session) string {
	if s.grant == nil || !s.grant.Scope().Modify && s.mobile == nil || s.aborting || s.interactionsStopped {
		return ""
	}
	var id string
	for _, i := range s.interactions {
		if !i.Pending() || !i.Blocking {
			continue
		}
		if i.Kind != InteractionQuestions || id != "" {
			return ""
		}
		id = i.ID
	}
	if id != "" {
		if m.idleQuestions == nil {
			m.idleQuestions = make(map[string]idleQuestion)
		}
		m.idleQuestions[s.ID] = idleQuestion{
			turn: m.keepTurn(s, id), owner: s.OwnerID, artifact: s.ArtifactID(), stream: s.StreamID, request: id,
			private: s.grant.StateChoice(), until: time.Now().Add(24 * time.Hour), phone: s.pausedPhone(),
		}
	}
	return id
}

// IdleQuestion identifies a lost waiter even if the browser missed the last
// stream event. Other owners, the app's conversations and ordinary session
// closures still see a 404.
func (m *Manager) IdleQuestion(owner int64, id string) (stream, request string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	q := m.idleQuestions[id]
	if q.owner != owner || q.phone != nil || !time.Now().Before(q.until) {
		return "", ""
	}
	return q.stream, q.request
}

// PausedTurn is the submitted portion of a Modify turn. The browser still
// owns any edits that haven't been sent. The prompt is the validated browser
// request so attachments remain separate from instructions on resubmission.
type PausedTurn struct {
	size            int
	Prompt          json.RawMessage
	Head            int
	Previous        []*QuestionRequest
	Question        Interaction
	Stream          string
	Private         *bool
	PrivacyRevision uint64
	Transcript      store.Transcript
}

// RememberModifyPrompt records a successful idle-only send for History.
func (s *Session) RememberModifyPrompt(prompt json.RawMessage, head int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closed && !s.stopping && !s.guardBlocked && s.grant.Scope().Modify {
		s.historyPrompt = prompt
		s.historyHead = head
	}
}

// PausedTurns only exposes this owner's browser questions for this artifact.
// Snapshots are immutable and remain valid after the process exits.
func (m *Manager) PausedTurns(owner int64, artifact string) map[string]*PausedTurn {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	turns := make(map[string]*PausedTurn)
	for id, q := range m.idleQuestions {
		if q.turn != nil && q.owner == owner && q.artifact == artifact && time.Now().Before(q.until) {
			turns[id] = q.turn
		}
	}
	return turns
}

// A Stop from a paused tab must not end a newer process of the conversation.
func (m *Manager) ForgetIdleQuestion(owner int64, id, stream string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	q, ok := m.idleQuestions[id]
	if ok && q.owner == owner && q.stream == stream {
		delete(m.idleQuestions, id)
		return true
	}
	return false
}

// Bound retained attachment data independently of the small restart markers.
// Evicting a snapshot still leaves its original tab able to answer.
func (m *Manager) keepTurn(s *Session, id string) *PausedTurn {
	if len(s.historyPrompt) == 0 || s.interactions[id].Questions == nil {
		return nil
	}
	const limit = 64 << 20
	turn := &PausedTurn{
		Prompt:          s.historyPrompt,
		Head:            s.historyHead,
		Question:        interactionSnapshot(s.interactions[id]),
		Stream:          s.StreamID,
		PrivacyRevision: s.privacyRevision,
		Private:         s.grant.StateChoice(),
		Transcript: store.Transcript{
			ArtifactID: s.ArtifactID(), SessionID: s.ID, Title: s.title, UpdatedAt: s.lastActive, Resumable: true,
		},
	}
	for _, key := range s.historyReplies {
		i := s.interactions[key]
		if i.Questions != nil && (i.State == InteractionCompleted || i.State == InteractionCancelled) {
			turn.Previous = append(turn.Previous, interactionSnapshot(i).Questions)
		}
	}
	turn.size = len(turn.Prompt)
	for _, reply := range append(turn.Previous, turn.Question.Questions) {
		data, _ := json.Marshal(reply)
		turn.size += len(data)
	}
	if turn.size > limit {
		return nil
	}
	used := turn.size
	var oldest []string
	for key, q := range m.idleQuestions {
		if q.turn != nil {
			used += q.turn.size
			oldest = append(oldest, key)
		}
	}
	if used > limit {
		sort.Slice(oldest, func(i, j int) bool { return m.idleQuestions[oldest[i]].until.Before(m.idleQuestions[oldest[j]].until) })
		for _, key := range oldest {
			q := m.idleQuestions[key]
			used -= q.turn.size
			q.turn = nil
			m.idleQuestions[key] = q
			if used <= limit {
				break
			}
		}
	}
	return turn
}
