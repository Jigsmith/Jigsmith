package agent

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"slices"
	"time"
	"unicode/utf8"
)

// MobileChat is an idempotent view of the latest turn, not a Pi event dump.
// The regular stream contains arguments, raw tool output, provider diagnostics
// and private images. Project before retention and expose only named fields.
type MobileChat struct {
	SessionID   string              `json:"session_id"`
	StreamID    string              `json:"stream_id"`
	ArtifactID  string              `json:"artifact_id"`
	Revision    uint64              `json:"revision"`
	Phase       string              `json:"phase"`
	LastRequest string              `json:"last_request"`
	Saved       uint64              `json:"saved"`
	HomeSaved   uint64              `json:"home_saved"`
	Messages    []TranscriptMessage `json:"messages"`
	Partial     string              `json:"partial,omitempty"`
	Omitted     bool                `json:"omitted,omitempty"`
	Pending     *MobileQuestions    `json:"pending,omitempty"`
	Theme       *MobileTheme        `json:"theme,omitempty"`
	// PrivateState is the artifact's saved-data setting as this view is
	// delivered. The API reads it from the library then.
	PrivateState bool `json:"private_state"`
}

type MobileQuestions struct {
	ID        string     `json:"id"`
	Revision  uint64     `json:"revision"`
	Questions []Question `json:"questions"`
}

// MobileTheme is an open theme card. Look is set once the choice is saved but
// its result still has to reach the agent.
type MobileTheme struct {
	ID       string `json:"id"`
	Revision uint64 `json:"revision"`
	Look     string `json:"look,omitempty"`
}

type promptRecord struct {
	digest   [32]byte
	accepted bool
}

// Only a mobile-started process has this observer. Session.mu protects it.
// A short wait returns a complete, bounded replacement. Background suspension
// or losing a response can neither duplicate a delta nor send a prompt.
type mobileObserver struct {
	device string
	// stream names the view the app is reading. It outlives a process that is
	// replaced after an idle question, so the app never has to switch streams.
	stream string
	// themes is whether this build of the app can show a theme card.
	themes  bool
	chat    MobileChat
	wake    chan struct{}
	prompts map[string]promptRecord
	// turn is the latest request, kept to restart it if its process ends
	// while a question waits.
	turn mobileTurn
	// reply stands in for the next user message: a restarted turn repeats the
	// request to the model, and the app shows only the answer that was new.
	reply *TranscriptMessage
}

type mobileTurn struct{ message, zone string }

// mobileRestart is a turn that repeats an earlier request. The app shows reply,
// the part it has not seen.
type mobileRestart struct {
	turn  mobileTurn
	reply *TranscriptMessage
}

var ErrMobilePrompt = errors.New("check this conversation before sending another request")

// mobileWait bounds one poll, so the HTTP layer can recheck enrollment.
const mobileWait = 7 * time.Second

func newMobileObserver(opts CreateOpts, stream string, baseline []TranscriptMessage) *mobileObserver {
	if opts.MobileDeviceID == "" {
		return nil
	}
	o := &mobileObserver{device: opts.MobileDeviceID, stream: stream, themes: opts.MobileThemes, prompts: map[string]promptRecord{}}
	o.chat.Phase = "ready"
	o.chat.Revision = 1
	o.chat.Messages = []TranscriptMessage{}
	for _, row := range baseline {
		o.add(row)
	}
	return o
}

func (s *Session) OnDevice(device string) bool {
	return device != "" && s.mobile != nil && s.mobile.device == device
}

// ServesStream reports whether this process is the one behind the view the
// device is reading.
func (s *Session) ServesStream(device, stream string) bool {
	return s.OnDevice(device) && s.mobile.stream == stream
}

// MobileRef names this conversation as its device reads it.
func (s *Session) MobileRef() MobileRef {
	return MobileRef{OwnerID: s.OwnerID, DeviceID: s.mobile.device, SessionID: s.ID, StreamID: s.mobile.stream}
}

// OnAnyDevice reports whether the session was started from the native app.
func (s *Session) OnAnyDevice() bool {
	return s.mobile != nil
}

func clip(text string, n int) string {
	if len(text) <= n {
		return text
	}
	for n > 0 && !utf8.RuneStart(text[n]) {
		n--
	}
	return text[:n] + "…"
}

func (o *mobileObserver) add(row TranscriptMessage) {
	if row.Theme != nil && !o.themes {
		return
	}
	row = compact(row)
	rows := o.chat.Messages
	size := row.size()
	first := len(rows)
	for first > 0 && len(rows)-first < 63 && size+rows[first-1].size() <= 64<<10 {
		first--
		size += rows[first].size()
	}
	if first > 0 {
		o.chat.Omitted = true
		rows = slices.Clone(rows[first:])
	}
	o.chat.Messages = append(rows, row)
}

// compact bounds one row. An answered question keeps its words and drops the
// choices the person did not pick.
func compact(row TranscriptMessage) TranscriptMessage {
	row.Text = clip(row.Text, 12<<10)
	if row.Questions == nil {
		return row
	}
	asked := cloneQuestionRequest(row.Questions)
	asked.ID, asked.ToolCallID = "", ""
	asked.Message = clip(asked.Message, 8<<10)
	for i := range asked.Questions {
		asked.Questions[i].Options = nil
		asked.Questions[i].Question = clip(asked.Questions[i].Question, 3<<10)
	}
	for i := range asked.Answers {
		asked.Answers[i].Text = clip(asked.Answers[i].Text, 6<<10)
	}
	row.Questions = asked
	return row
}

func (row TranscriptMessage) size() int {
	size := len(row.Text)
	if row.Questions == nil {
		return size
	}
	size += len(row.Questions.Message)
	for _, question := range row.Questions.Questions {
		size += len(question.Question)
	}
	for _, answer := range row.Questions.Answers {
		size += len(answer.Text)
		for _, choice := range answer.Selected {
			size += len(choice)
		}
	}
	return size
}

// settled records what the person decided once the agent has received it. A
// reply the usage policy refused never gets here, so it is never shown as sent.
func (o *mobileObserver) settled(interaction Interaction) {
	interaction = interactionSnapshot(interaction)
	switch {
	case interaction.Pending():
		return
	case interaction.Questions != nil:
		o.add(TranscriptMessage{Role: "questions", Questions: interaction.Questions})
	case interaction.Theme != nil:
		o.add(TranscriptMessage{Role: "theme", Theme: &ThemeRequest{
			Look: interaction.Theme.Look, Cancelled: interaction.Theme.Cancelled, Expired: interaction.Theme.Expired,
		}})
	default:
		return
	}
	o.notify()
}

func (o *mobileObserver) notify() {
	o.chat.Revision++
	if o.wake != nil {
		close(o.wake)
		o.wake = nil
	}
}

func (o *mobileObserver) observe(line []byte) {
	var event struct {
		Type                  string
		IsError               bool
		Message               json.RawMessage
		AssistantMessageEvent struct{ Type, Delta string }
	}
	if json.Unmarshal(line, &event) != nil {
		return
	}
	switch event.Type {
	case "agent_start":
		o.chat.Phase = "working"
		o.chat.Partial = ""
	case "message_update":
		delta := event.AssistantMessageEvent
		if delta.Type != "text_delta" || len(o.chat.Partial) >= 12<<10 {
			return
		}
		o.chat.Partial = clip(o.chat.Partial+delta.Delta, 12<<10)
	case "message_end":
		var msg struct {
			Role, StopReason string
			Content          json.RawMessage
		}
		if json.Unmarshal(event.Message, &msg) != nil || msg.Role != "user" && msg.Role != "assistant" {
			return
		}
		o.chat.Partial = ""
		if msg.Role == "user" && o.reply != nil {
			o.add(*o.reply)
			o.reply = nil
			break
		}
		for _, row := range project([]piMessage{{Role: msg.Role, Content: msg.Content}}, nil) {
			// Both are recorded with their outcome (settled).
			if row.Questions == nil && row.Theme == nil {
				o.add(row)
			}
		}
		if msg.StopReason == "error" {
			o.chat.Phase = "failed"
		}
		if msg.StopReason == "aborted" {
			o.chat.Phase = "stopped"
		}
	case "tool_execution_end":
		rows := o.chat.Messages
		if !event.IsError || len(rows) == 0 || rows[len(rows)-1].Role != "tool" {
			return
		}
		rows[len(rows)-1].Failed = true
	case "jigsmith_artifact_saved", "jigsmith_state_changed":
		o.chat.Saved++
	case "jigsmith_home_widget_saved":
		o.chat.Saved++
		o.chat.HomeSaved++
	case "jigsmith_guard_blocked":
		o.chat.Phase = "blocked"
	case "jigsmith_spend_cap":
		o.chat.Phase = "allowance"
	case "jigsmith_interaction", "jigsmith_privacy":
		// Both are read again at delivery.
	case "agent_settled":
		if o.chat.Phase == "working" || o.chat.Phase == "sending" {
			o.chat.Phase = "ready"
		}
		o.chat.Partial = ""
	default:
		return
	}
	o.notify()
}

// MobileUpdates wakes only for a change visible to the foreground UI. A
// bounded wait also lets the HTTP layer recheck enrollment before delivery.
func (s *Session) MobileUpdates(ctx context.Context, since uint64) (MobileChat, error) {
	s.mu.Lock()
	o := s.mobile
	if o == nil {
		s.mu.Unlock()
		return MobileChat{}, ErrMobilePrompt
	}
	if since == o.chat.Revision {
		if o.wake == nil {
			o.wake = make(chan struct{})
		}
		wake := o.wake
		s.mu.Unlock()
		timer := time.NewTimer(mobileWait)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return MobileChat{}, ctx.Err()
		case <-s.done:
			return MobileChat{}, ErrMobilePrompt
		case <-wake:
		case <-timer.C:
		}
		s.mu.Lock()
	}
	defer s.mu.Unlock()
	if s.closed || s.stopping {
		return MobileChat{}, ErrMobilePrompt
	}
	return s.mobileChatLocked(), nil
}

// mobileChatLocked is the complete view the app shows. The caller holds mu.
func (s *Session) mobileChatLocked() MobileChat {
	out := s.mobile.chat
	out.SessionID = s.ID
	out.StreamID = s.mobile.stream
	out.ArtifactID = s.ArtifactID()
	out.Messages = slices.Clone(out.Messages)
	if out.Messages == nil {
		out.Messages = []TranscriptMessage{}
	}
	// One card at a time, in the order the agent opened them.
	var next *Interaction
	for _, q := range s.interactions {
		if q.Pending() && (q.Questions != nil || q.Theme != nil) && (next == nil || q.order < next.order) {
			next = &q
		}
	}
	switch {
	case next == nil:
	case next.Questions != nil:
		out.Pending = &MobileQuestions{ID: next.ID, Revision: next.Revision, Questions: cloneQuestionRequest(next.Questions).Questions}
	default:
		out.Theme = &MobileTheme{ID: next.ID, Revision: next.Revision, Look: next.Theme.Look}
	}
	return out
}

// MobilePrompt reserves the request ID before writing Pi's stdin. A repeated
// accepted ID is a read, including after settlement. An uncertain admission
// cannot be submitted again. The process ID is separately checked by the API.
// held is checked as the prompt is written; a prompt it refuses was never sent.
func (s *Session) MobilePrompt(ctx context.Context, id, message, zone string, held func() error) error {
	digest := sha256.Sum256([]byte(zone + "\x00" + message))
	s.mu.Lock()
	o := s.mobile
	if o == nil || id == "" {
		s.mu.Unlock()
		return ErrMobilePrompt
	}
	if old, exists := o.prompts[id]; exists {
		s.mu.Unlock()
		if old.digest == digest && old.accepted {
			return nil
		}
		return ErrMobilePrompt
	}
	if len(o.prompts) >= 512 || o.chat.Phase == "sending" || s.streaming || s.promptInFlight {
		s.mu.Unlock()
		return ErrMobilePrompt
	}
	o.prompts[id] = promptRecord{digest: digest}
	o.begin(mobileTurn{message, zone}, nil)
	s.mu.Unlock()
	err := s.prompt(ctx, message, nil, nil, zone, true, held)
	s.mu.Lock()
	defer s.mu.Unlock()
	if err == nil {
		o.prompts[id] = promptRecord{digest: digest, accepted: true}
		o.chat.LastRequest = id
	}
	if errors.Is(err, ErrPrivacyChanged) {
		delete(o.prompts, id)
	}
	o.sent(err)
	return err
}

func (o *mobileObserver) begin(turn mobileTurn, reply *TranscriptMessage) {
	o.turn, o.reply = turn, reply
	o.chat.Phase = "sending"
	o.notify()
}

func (o *mobileObserver) sent(err error) {
	if err != nil && o.chat.Phase == "sending" {
		switch {
		case errors.Is(err, ErrPrivacyChanged):
			o.chat.Phase = "ready"
		case errors.Is(err, ErrInteractionStopping):
			o.chat.Phase = "stopped"
		default:
			o.chat.Phase = "failed"
		}
	}
	o.notify()
}

// Revoke the sidecar credential as well as disconnecting waiting readers.
func (m *Manager) CloseDevice(owner int64, device string) {
	if device == "" {
		return
	}
	m.endedDevices.Store(device, true)
	var closing []*Session
	m.mu.Lock()
	for _, s := range m.sessions {
		if s.OwnerID == owner && s.grant.Device() == device {
			s.markStopping()
			closing = append(closing, s)
		}
	}
	m.forgetPausedDevice(owner, device)
	m.mu.Unlock()
	for _, s := range closing {
		m.cfg.Credentials.Revoke(s.grant)
		s.kill()
	}
}

func (m *Manager) deviceEnded(device string) bool {
	_, ended := m.endedDevices.Load(device)
	return device != "" && ended
}
