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
	submission                string
	private                   *bool
	until                     time.Time
}

func (q idleQuestion) matches(opts CreateOpts) bool {
	return q.stream == opts.IdleQuestionStream && q.owner == opts.OwnerID &&
		q.artifact == opts.ArtifactID && time.Now().Before(q.until) && opts.MobileDeviceID == ""
}

// Called under both manager and session locks. Never replay an approval or a
// reply that may already have reached the tool.
func (m *Manager) rememberQuestion(s *Session) string {
	if s.grant == nil || !s.grant.Scope().Modify || s.aborting || s.interactionsStopped {
		return ""
	}
	var id, submission string
	for _, i := range s.interactions {
		if !i.Pending() || !i.Blocking {
			continue
		}
		if i.Kind != InteractionQuestions || id != "" {
			return ""
		}
		id, submission = i.ID, i.SubmissionID
	}
	if id != "" {
		if m.idleQuestions == nil {
			m.idleQuestions = make(map[string]idleQuestion)
		}
		m.idleQuestions[s.ID] = idleQuestion{
			turn: m.keepTurn(s, id), owner: s.OwnerID, artifact: s.ArtifactID(), stream: s.StreamID, request: id,
			submission: submission, private: s.grant.StateChoice(), until: time.Now().Add(24 * time.Hour),
		}
	}
	return id
}

// IdleQuestion identifies a lost waiter even if the browser missed the last
// stream event. Other owners and ordinary session closures still see a 404.
// The submission is the waiter's creation-time owner, empty for a plain turn.
func (m *Manager) IdleQuestion(owner int64, id string) (stream, request, submission string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	q := m.idleQuestions[id]
	if q.owner != owner || !time.Now().Before(q.until) {
		return "", "", ""
	}
	return q.stream, q.request, q.submission
}

// IdleQuestionFor reports the request of the owner's paused waiter only for the
// named stream, artifact (when supplied) and exact submission. A plain turn has
// no submission owner, so a submission reconnect never aliases its question.
func (m *Manager) IdleQuestionFor(owner int64, id, stream, artifact, submission string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	q := m.idleQuestions[id]
	if q.owner != owner || stream == "" || q.stream != stream || !time.Now().Before(q.until) {
		return ""
	}
	if submission == "" || q.submission != submission {
		return ""
	}
	if artifact != "" && q.artifact != artifact {
		return ""
	}
	return q.request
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
	s.rememberModifyPromptLocked(prompt, head, "")
}

func (s *Session) rememberModifyPromptLocked(prompt json.RawMessage, head int, submission string) {
	if len(prompt) == 0 || s.closed || s.stopping || s.guardBlocked || !s.grant.Scope().Modify {
		return
	}
	s.historyPrompt = prompt
	s.historyHead = head
	s.historySubmission = submission
}

// rememberSubmissionHistoryLocked ties a validated Modify prompt to the
// receipt's authoritative acceptance and releases the receipt's copy. Caller
// holds s.mu.
func (s *Session) rememberSubmissionHistoryLocked(r *submissionReceipt) {
	if r == nil || r.historyRecorded || len(r.historyPrompt) == 0 {
		return
	}
	prompt, head := r.historyPrompt, r.historyHead
	r.historyRecorded = true
	r.historyPrompt = nil
	r.historyHead = 0
	s.rememberModifyPromptLocked(prompt, head, r.id)
}

// clearSubmissionHistoryLocked drops a terminal receipt's retained prompt,
// including the session snapshot it installed. Caller holds s.mu.
func (s *Session) clearSubmissionHistoryLocked(r *submissionReceipt) {
	if r == nil {
		return
	}
	r.historyPrompt = nil
	r.historyHead = 0
	if s.historySubmission == r.id {
		s.historyPrompt = nil
		s.historyHead = 0
		s.historySubmission = ""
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

// AttachmentProtectionSessions lists conversation identities that may still
// hold active, pending, paused or saving attachment references. It includes
// draining sessions (which finish their final transcript save before leaving
// m.sessions), reserved starts and unexpired paused-question markers so a
// runtime staging sweep can skip whole conversations without racing them.
func (m *Manager) AttachmentProtectionSessions() []string {
	if m == nil {
		return nil
	}
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	seen := make(map[string]bool, len(m.sessions)+len(m.starting)+len(m.idleQuestions))
	out := make([]string, 0, len(m.sessions)+len(m.starting)+len(m.idleQuestions))
	add := func(id string) {
		if id != "" && !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	for id := range m.sessions {
		add(id)
	}
	for id := range m.starting {
		add(id)
	}
	for id, q := range m.idleQuestions {
		if now.Before(q.until) {
			add(id)
		}
	}
	sort.Strings(out)
	return out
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
