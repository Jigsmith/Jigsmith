package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Interaction is a server-owned live waiter. Kind adapters own its domain data
// and safe model projection; the common module owns admission and delivery.
// Questions is the compatibility view for the first concrete adapter.
type Interaction struct {
	ID                string           `json:"id"`
	ToolCallID        string           `json:"toolCallId"`
	Kind              string           `json:"kind"`
	State             string           `json:"state"`
	Revision          uint64           `json:"revision"`
	Blocking          bool             `json:"blocking"`
	DeliveryPending   bool             `json:"deliveryPending"`
	Questions         *QuestionRequest `json:"questions,omitempty"`
	Theme             *ThemeRequest    `json:"theme,omitempty"`
	resolving         bool
	claim             uint64
	order             int               // position among the session's requests
	recorded          bool              // its outcome reached the agent (recordOutcome)
	ProposalID        string            `json:"proposalId,omitempty"`
	Permission        PermissionRequest `json:"-"`
	DecisionCommitted bool              `json:"-"`
	// Decision is the terminal state the committed decision settles to.
	Decision string `json:"-"`
}

const (
	InteractionQuestions    = "questions"
	InteractionAPIConnector = "api-connector"
	InteractionPermission   = "permission"
	InteractionTheme        = "theme"
	InteractionPending      = "pending"
	InteractionCompleted    = "completed"
	InteractionCancelled    = "cancelled"
	InteractionExpired      = "expired"
	InteractionBlocked      = "blocked"
)

var (
	ErrInteractionBusy            = errors.New("a response is already in progress; please wait")
	ErrInteractionStale           = errors.New("this request has changed; refresh it before responding")
	ErrInteractionClosed          = errors.New("this request is no longer waiting for a response")
	ErrInteractionDeliveryPending = errors.New("your decision was saved; refresh the request to send its result")
	ErrInteractionStopping        = errors.New("the current request is stopping; please try again when it finishes")
	ErrInvalidInteractionAction   = errors.New("invalid interaction action")
	// Compatibility for the question-only interface. Stale and closed are now
	// distinct on the common, revision-checked interface.
	ErrInteractionExpired        = ErrInteractionClosed
	errInteractionDeliveryFailed = errors.New("could not send your response; please try again")
	errPartialWrite              = fmt.Errorf("%w: part of it was sent", ErrInteractionClosed)
)

func (interaction Interaction) Pending() bool { return interaction.State == InteractionPending }

// InteractionCompletion is constructed only by trusted adapters in this
// package. HTTP callers cannot initialize a reply from a private request DTO.
// value is an explicitly marshaled, model-safe projection; it is never cached.
// committed means the domain decision must survive a failed delivery. Such a
// failure enables only RedeliverInteraction, which must reread the domain result.
// Effect-free questions use committed=false and remain editable on failure.
type InteractionCompletion struct {
	kind      string
	state     string
	value     string
	cancelled bool
	committed bool
	questions *QuestionRequest
	theme     *ThemeRequest
	// prepareCommit runs adapter-owned durable work before a committed
	// decision is recorded. apply runs with Session.mu held and must only
	// assign in-memory fields; release ends persistence admission.
	prepareCommit func(ctx context.Context, s *Session, id string) (apply func(*Interaction), release func(), err error)
	// afterDelivery records a delivered, effect-free outcome whose history
	// must not depend on the HTTP connection or Pi's later settlement.
	afterDelivery func(ctx context.Context, s *Session, interaction Interaction) error
}

// InteractionResolver must honor ctx and do only bounded local work. It may
// capture a private HTTP input for the duration of that call, but neither that
// input nor the resolver is retained or logged by the session. Completion is a
// separate explicit safe projection. Reconciliation must only read a previously
// decided domain record; it cannot make a new decision.
type InteractionResolver func(context.Context, Interaction) (InteractionCompletion, error)

func (s *Session) Interaction(id string) (Interaction, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	interaction, ok := s.interactions[id]
	return interactionSnapshot(interaction), ok
}

func interactionSnapshot(interaction Interaction) Interaction {
	if interaction.Questions != nil {
		questions := cloneQuestionRequest(interaction.Questions)
		questions.Pending = interaction.Pending()
		questions.Cancelled = interaction.State == InteractionCancelled || interaction.State == InteractionExpired || interaction.State == InteractionBlocked
		questions.Expired = interaction.State == InteractionExpired
		questions.Blocked = interaction.State == InteractionBlocked
		interaction.Questions = questions
	}
	if interaction.Theme != nil {
		theme := cloneThemeRequest(interaction.Theme)
		theme.Pending = interaction.Pending()
		// A committed look remains the outcome even if delivery later expires:
		// the library preference was already saved.
		theme.Cancelled = (interaction.State == InteractionCancelled || interaction.State == InteractionExpired) && theme.Look == ""
		theme.Expired = interaction.State == InteractionExpired
		interaction.Theme = theme
	}
	return interaction
}

// Caller holds mu. Only blocking pending interactions suspend ordinary prompts.
func (s *Session) hasPendingInteractions() bool {
	for _, interaction := range s.interactions {
		if interaction.Blocking && interaction.Pending() {
			return true
		}
	}
	return false
}

func (s *Session) addInteraction(interaction Interaction) bool {
	s.mu.Lock()
	if s.interactions == nil {
		s.interactions = map[string]Interaction{}
	}
	_, duplicate := s.interactions[interaction.ID]
	if interaction.Kind == InteractionPermission && s.permissionAlreadyAsked(interaction.Permission) {
		duplicate = true
	}
	if s.closed || s.stopping || s.aborting || s.interactionsStopped || duplicate || len(s.interactions) >= 128 {
		s.mu.Unlock()
		return false
	}
	interaction.State, interaction.Revision, interaction.DeliveryPending = InteractionPending, 1, false
	interaction.order = len(s.interactions) // none is ever removed
	interaction.Questions = cloneQuestionRequest(interaction.Questions)
	interaction.Theme = cloneThemeRequest(interaction.Theme)
	s.interactions[interaction.ID] = interaction
	s.lastActive = time.Now()
	s.mu.Unlock()
	if interaction.Blocking {
		s.clearTurnClock()
	}
	s.interactionChanged(interaction.ID)
	return true
}

// ResolveInteraction admits one new decision. A separate decision gate orders
// it against competing actions and Abort; mu is never held across local work or
// stdin I/O. Close and tool termination do not wait for the decision gate.
func (s *Session) ResolveInteraction(ctx context.Context, id string, revision uint64, expectedKind string, decide InteractionResolver) error {
	return s.resolveInteraction(ctx, id, revision, expectedKind, false, decide)
}

// RedeliverInteraction only reconciles a committed, undelivered decision. It
// always invokes reconcile again, so a removed connection can become
// disconnected instead of replaying a cached approved result.
func (s *Session) RedeliverInteraction(ctx context.Context, id string, revision uint64, expectedKind string, reconcile InteractionResolver) error {
	return s.resolveInteraction(ctx, id, revision, expectedKind, true, reconcile)
}

func (s *Session) resolveInteraction(ctx context.Context, id string, revision uint64, expectedKind string, redeliver bool, resolve InteractionResolver) error {
	if revision == 0 || expectedKind == "" || resolve == nil {
		return ErrInvalidInteractionAction
	}
	// Admitted decision work stays counted through persistence so teardown
	// cannot release this conversation's identity and let a resume load an
	// older choice snapshot before the commit is recorded.
	s.mu.Lock()
	if s.decisionsClosed {
		s.mu.Unlock()
		return ErrInteractionClosed
	}
	s.activeDecisions.Add(1)
	s.mu.Unlock()
	defer s.activeDecisions.Done()
	// A shorter caller deadline still wins. Adapters must honor cancellation;
	// no goroutine may outlive admission to commit a delayed decision.
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	release, err := s.acquireDecision(ctx)
	if err != nil {
		return err
	}
	defer func() {
		if release != nil {
			release()
		}
	}()
	s.mu.Lock()
	interaction, err := s.currentInteractionLocked(id, revision, expectedKind)
	if interaction.resolving && (err == nil || errors.Is(err, ErrInteractionStale)) {
		err = ErrInteractionBusy
	}
	if err == nil && interaction.DeliveryPending != redeliver {
		if interaction.DeliveryPending {
			err = ErrInteractionDeliveryPending
		} else {
			err = ErrInvalidInteractionAction
		}
	}
	if err == nil {
		interaction.claim++
		interaction.resolving = true
		s.interactions[id] = interaction
	}
	s.mu.Unlock()
	if err != nil {
		return err
	}
	claim := interaction.claim
	defer func() {
		s.mu.Lock()
		current := s.interactions[id]
		if current.claim == claim {
			current.resolving = false
			s.interactions[id] = current
		}
		s.mu.Unlock()
	}()

	completion, err := resolve(ctx, interactionSnapshot(interaction))
	if err != nil {
		return err // The owning HTTP adapter maps allowlisted domain errors.
	}
	if completion.kind != expectedKind || (completion.state != InteractionCompleted && completion.state != InteractionCancelled) || completion.value == "" || (redeliver && !completion.committed) {
		return ErrInvalidInteractionAction
	}
	if completion.committed && !redeliver {
		var apply func(*Interaction)
		var releasePersist func()
		if completion.prepareCommit != nil {
			apply, releasePersist, err = completion.prepareCommit(ctx, s, id)
			if err != nil {
				return err
			}
		}
		s.mu.Lock()
		// A saved decision outlives its waiter. Even if the tool ended during
		// the commit, record the fact without reopening delivery or saving
		// the private response.
		_, err = s.currentInteractionLocked(id, revision, expectedKind)
		interaction = s.interactions[id]
		interaction.DecisionCommitted, interaction.Decision = true, completion.state
		interaction.DeliveryPending = err == nil
		interaction.Revision++
		revision = interaction.Revision
		// Keep the committed theme choice on the live waiter so recovery
		// reports what this interaction decided, not a later preference change.
		if apply != nil {
			apply(&interaction)
		}
		s.interactions[id] = interaction
		s.mu.Unlock()
		if releasePersist != nil {
			releasePersist()
		}
		if err != nil {
			s.interactionChanged(id)
			return err
		}
	}
	// Admission ends after bounded local work. Delivery has its own per-waiter
	// claim; Stop never waits on the decision gate for a blocked pipe.
	release()
	release = nil
	if contextErr := ctx.Err(); contextErr != nil {
		if !completion.committed {
			return contextErr
		}
		s.interactionChanged(id)
		return ErrInteractionDeliveryPending
	}

	line, err := json.Marshal(struct {
		Type      string `json:"type"`
		ID        string `json:"id"`
		Value     string `json:"value"`
		Cancelled bool   `json:"cancelled"`
	}{"extension_ui_response", id, completion.value, completion.cancelled})
	if err != nil {
		return ErrInvalidInteractionAction
	}
	unclaim := func() {}
	err = s.writePi(ctx, append(line, '\n'), func() error {
		s.mu.Lock()
		defer s.mu.Unlock()
		if _, err := s.currentInteractionLocked(id, revision, expectedKind); err != nil {
			return err
		}
		var err error
		unclaim, err = s.claimFor(ctx) // the turn resumes for whoever answered
		return err
	})
	if err != nil {
		unclaim()
	}

	if err == nil {
		delivered := interaction
		s.mu.Lock()
		updated, updateErr := s.currentInteractionLocked(id, revision, expectedKind)
		if noted := s.interactions[id]; noted.claim == claim && noted.State == completion.state {
			interaction, updateErr = noted, nil // noteReplyReceived came first
		} else if updateErr == nil {
			updated.State = completion.state
			updated.DeliveryPending = false
			updated.resolving = false
			updated.Revision++
			if completion.questions != nil {
				updated.Questions = cloneQuestionRequest(completion.questions)
			}
			if completion.theme != nil {
				theme := cloneThemeRequest(completion.theme)
				if updated.Theme != nil {
					theme.ID, theme.ToolCallID, theme.Token = updated.Theme.ID, updated.Theme.ToolCallID, updated.Theme.Token
				}
				updated.Theme = theme
			}
			s.interactions[id] = updated
			s.lastActive = time.Now()
			interaction = updated
		}
		s.mu.Unlock()
		// The reply reached Pi, so a delivered outcome stays recorded even if
		// Pi retired the waiter before the post-write revision check.
		var persistErr error
		if completion.afterDelivery != nil {
			persistErr = completion.afterDelivery(ctx, s, delivered)
		}
		if persistErr != nil {
			if updateErr == nil {
				s.armTurnClock()
				s.interactionChanged(id)
			}
			return persistErr
		}
		if updateErr != nil {
			err = updateErr
		}
	}
	if err != nil {
		s.mu.Lock()
		_, fenceErr := s.currentInteractionLocked(id, revision, expectedKind)
		s.mu.Unlock()
		if fenceErr != nil {
			return fenceErr
		}
		if completion.committed {
			s.interactionChanged(id) // Publish recovery only after delivery failed.
			return ErrInteractionDeliveryPending
		}
		return err // writePi returns only safe sentinels/context errors.
	}
	s.armTurnClock() // It checks all remaining blocking waiters under mu.
	s.interactionChanged(id)
	return nil
}

// Caller holds mu. Revision checks are also a cancellation fence after I/O:
// tool termination or Close cannot be overwritten by a late completion.
func (s *Session) currentInteractionLocked(id string, revision uint64, expectedKind string) (Interaction, error) {
	interaction, ok := s.interactions[id]
	if !ok || !interaction.Pending() || s.closed || s.stopping || s.interactionsStopped {
		return Interaction{}, ErrInteractionClosed
	}
	if s.aborting {
		return Interaction{}, ErrInteractionStopping
	}
	if interaction.Kind != expectedKind {
		return Interaction{}, ErrInvalidInteractionAction
	}
	if interaction.Revision != revision {
		// Admission still needs the active claim to distinguish a duplicate
		// carrying the browser's pre-decision revision from a stale draft.
		return interaction, ErrInteractionStale
	}
	return interaction, nil
}

// acquireDecision serializes bounded local work, with cancellable admission.
// The gate is initialized under mu to support both managed and test sessions.
func (s *Session) acquireDecision(ctx context.Context) (func(), error) {
	s.mu.Lock()
	if s.decisionGate == nil {
		s.decisionGate = make(chan struct{}, 1)
	}
	gate := s.decisionGate
	s.mu.Unlock()
	select {
	case gate <- struct{}{}:
		if err := ctx.Err(); err != nil {
			<-gate
			return nil, err
		}
		return func() { <-gate }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// writePi is the only context-bound RPC/interaction writer. A deadline closes
// the session independently of either gate, interrupting a blocked Write and
// releasing writeMu. Partial/ambiguous writes also close the pipe; only a clean
// zero-byte failure leaves an effect-free question editable.
func (s *Session) writePi(ctx context.Context, line []byte, admit func() error) error {
	stopKill := context.AfterFunc(ctx, s.kill)
	defer stopKill()
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if admit != nil {
		if err := admit(); err != nil {
			return err
		}
	}
	n, err := s.stdin.Write(line)
	if err != nil || n != len(line) {
		if n != 0 {
			s.kill()
			return errPartialWrite
		}
		return errInteractionDeliveryFailed
	}
	return nil
}

// expireInteractions retires waiters independently of the decision gate. A
// late local callback or pipe write cannot revive a stopped/completed tool.
func (s *Session) expireInteractions(toolCallID string) {
	s.mu.Lock()
	var changed []string
	for id, interaction := range s.interactions {
		if interaction.Pending() && (toolCallID == "" || interaction.ToolCallID == toolCallID) {
			interaction.State = InteractionExpired
			interaction.DeliveryPending = false
			interaction.resolving = false
			interaction.Revision++
			s.interactions[id] = interaction
			changed = append(changed, id)
		}
	}
	s.mu.Unlock()
	for _, id := range changed {
		s.interactionChanged(id)
	}
}

// recordOutcome notes that the tool call which opened a card has finished with
// the person's decision, for History and the app. A skipped card's result does
// not name its request, so the call identifies it. A provider can reuse a tool
// call ID: the newest card not yet recorded is the one that finished.
func (s *Session) recordOutcome(kind, toolCallID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var finished *Interaction
	for _, i := range s.interactions {
		if i.Kind == kind && i.ToolCallID == toolCallID && !i.recorded && !i.Pending() && i.State != InteractionBlocked &&
			(finished == nil || i.order > finished.order) {
			finished = &i
		}
	}
	if finished == nil {
		return
	}
	finished.recorded = true
	s.interactions[finished.ID] = *finished
	if kind == InteractionQuestions && finished.State != InteractionExpired {
		s.historyReplies = append(s.historyReplies, finished.ID)
	}
	if s.mobile != nil {
		s.mobile.settled(*finished)
	}
}

// noteReplyReceived settles a question whose tool finished before the writer of
// its reply could note the delivery. The tool's result says what it received.
func (s *Session) noteReplyReceived(toolCallID string, result json.RawMessage) {
	var received struct {
		Details struct {
			Jigsmith                    string
			Answers                     []QuestionAnswer
			Message                     string
			Cancelled, Expired, Blocked bool
		}
	}
	if json.Unmarshal(result, &received) != nil || received.Details.Jigsmith != "questions_answered" ||
		received.Details.Expired || received.Details.Blocked {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, i := range s.interactions {
		if i.Kind != InteractionQuestions || i.ToolCallID != toolCallID || !i.Pending() || !i.resolving {
			continue
		}
		i.State = InteractionCompleted
		if received.Details.Cancelled {
			i.State = InteractionCancelled
		}
		i.Questions = cloneQuestionRequest(i.Questions)
		i.Questions.Answers, i.Questions.Message = received.Details.Answers, received.Details.Message
		i.Revision++
		s.interactions[id] = i
	}
}

func (s *Session) interactionChanged(id string) {
	interaction, ok := s.Interaction(id)
	if !ok {
		return
	}
	fields := map[string]any{
		"type": "jigsmith_interaction", "requestId": id, "kind": interaction.Kind,
		"state": interaction.State, "revision": interaction.Revision,
		"blocking": interaction.Blocking, "pending": interaction.Pending(),
		"deliveryPending": interaction.DeliveryPending,
	}
	if interaction.Kind == InteractionPermission && interaction.DecisionCommitted {
		fields["decisionCommitted"] = true
	}
	if interaction.Kind == InteractionTheme && interaction.Theme != nil && interaction.Theme.Look != "" {
		fields["committed"] = true
	}
	event, _ := json.Marshal(fields)
	s.broadcast(event)
}
