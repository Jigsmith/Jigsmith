package agent

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestInteractionOwnsQuestionLifecycleAndRevision(t *testing.T) {
	s, input := newQuestionSession(t)
	interaction, ok := s.Interaction("request-1")
	require.True(t, ok)
	assert.Equal(t, InteractionQuestions, interaction.Kind)
	assert.Equal(t, InteractionPending, interaction.State)
	assert.EqualValues(t, 1, interaction.Revision)
	assert.True(t, interaction.Blocking)
	assert.True(t, interaction.Questions.Pending)
	require.NoError(t, s.RespondQuestions(context.Background(), interaction.ID, QuestionAction{Revision: 1, Action: "skip"}))
	completed, _ := s.Interaction(interaction.ID)
	assert.Equal(t, InteractionCancelled, completed.State)
	assert.EqualValues(t, 2, completed.Revision)
	assert.False(t, completed.Pending())
	assert.True(t, completed.Questions.Cancelled)
	assert.False(t, completed.Questions.Expired)
	assert.ErrorIs(t, s.RespondQuestions(context.Background(), interaction.ID, QuestionAction{Revision: 1, Action: "skip"}), ErrInteractionExpired)
	assert.Equal(t, 1, strings.Count(input.String(), "\n"))
	var event map[string]any
	require.NoError(t, json.Unmarshal(s.backlog[len(s.backlog)-1].Data, &event))
	assert.Equal(t, "jigsmith_interaction", event["type"])
	assert.Equal(t, "cancelled", event["state"])
	assert.Equal(t, float64(2), event["revision"])
}

func TestInteractionRejectsStaleMissingOrIncompatibleActions(t *testing.T) {
	for name, action := range map[string]QuestionAction{
		"stale revision":    {Revision: 8, Action: "skip"},
		"missing revision":  {Action: "skip"},
		"unknown action":    {Revision: 1, Action: "approve"},
		"answer as skip":    {Revision: 1, Action: "skip", Response: QuestionResponse{Answers: []QuestionAnswer{{ID: "view", Text: "Weekly"}}}},
		"message as answer": {Revision: 1, Action: "answer", Response: QuestionResponse{Message: "Change direction"}},
		"empty message":     {Revision: 1, Action: "message"},
	} {
		t.Run(name, func(t *testing.T) {
			s, input := newQuestionSession(t)
			require.Error(t, s.RespondQuestions(context.Background(), "request-1", action))
			interaction, _ := s.Interaction("request-1")
			assert.True(t, interaction.Pending())
			assert.EqualValues(t, 1, interaction.Revision)
			assert.Empty(t, input.String())
		})
	}
}

func TestInteractionExpiresWithoutBeingRecordedAsAnExplicitSkip(t *testing.T) {
	s, _ := newQuestionSession(t)
	s.expireInteractions("unrelated-tool")
	interaction, _ := s.Interaction("request-1")
	require.True(t, interaction.Pending())
	s.expireInteractions("tool-1")
	interaction, _ = s.Interaction("request-1")
	assert.Equal(t, InteractionExpired, interaction.State)
	assert.True(t, interaction.Questions.Expired)
	assert.EqualValues(t, 2, interaction.Revision)
	s.expireInteractions("")
	interaction, _ = s.Interaction("request-1")
	assert.EqualValues(t, 2, interaction.Revision, "repeated cancellation does not invent a new revision")
}

func TestInteractionWriteFailurePreservesRevisionAndCanBeRetried(t *testing.T) {
	s, input := newQuestionSession(t)
	input.fail = true
	action := QuestionAction{Revision: 1, Action: "message", Response: QuestionResponse{Message: "A shopping list instead"}}
	require.Error(t, s.RespondQuestions(context.Background(), "request-1", action))
	interaction, _ := s.Interaction("request-1")
	assert.EqualValues(t, 1, interaction.Revision)
	assert.True(t, interaction.Pending())
	input.fail = false
	require.NoError(t, s.RespondQuestions(context.Background(), "request-1", action))
	interaction, _ = s.Interaction("request-1")
	assert.Equal(t, InteractionCompleted, interaction.State)
	assert.Equal(t, "A shopping list instead", interaction.Questions.Message)
	s.blockQuestionReply("request-1", "tool-1")
	interaction, _ = s.Interaction("request-1")
	assert.Equal(t, InteractionBlocked, interaction.State)
	assert.EqualValues(t, 3, interaction.Revision)
	assert.Empty(t, interaction.Questions.Message)
}

func TestInteractionCapturesSubmissionOwnershipAtCreation(t *testing.T) {
	s := newDetachedSession(t, "artifact")
	s.mgr = &Manager{}
	pendingSubmission(t, s, "sub-a", SubmissionAccepted)
	start := backlogLen(s)
	require.True(t, s.addInteraction(Interaction{ID: "q-a", Kind: InteractionPermission, Blocking: true}))
	created := eventsSince(t, s, start)
	require.Len(t, created, 1)
	assert.Equal(t, "sub-a", created[0]["submission_id"])

	// A later turn becoming active must not rewrite the owner captured when
	// the waiter was created.
	s.mu.Lock()
	s.activeSubmission = "sub-b"
	s.mu.Unlock()
	_, ticket := s.TicketState("sub-a")
	require.Len(t, ticket.PendingInteractions, 1)
	assert.Equal(t, "q-a", ticket.PendingInteractions[0]["requestId"])
	assert.Equal(t, "sub-a", ticket.PendingInteractions[0]["submission_id"])

	start = backlogLen(s)
	s.expireInteractions("")
	expired := eventsSince(t, s, start)
	require.Len(t, expired, 1)
	assert.Equal(t, "sub-a", expired[0]["submission_id"])
}

func TestInteractionSnapshotPreservesForeignQuestionOwner(t *testing.T) {
	s := newDetachedSession(t, "artifact")
	s.mgr = &Manager{}
	pendingSubmission(t, s, "sub-a", SubmissionDone)
	pendingSubmission(t, s, "sub-b", SubmissionAccepted)
	question := &QuestionRequest{ID: "q-b", Questions: []Question{{ID: "format", Question: "Which format?"}}}
	require.True(t, s.addInteraction(Interaction{ID: "q-b", Kind: InteractionQuestions, Blocking: true, Questions: question}))

	_, ticket := s.TicketState("sub-a")
	assert.Equal(t, SubmissionDone, ticket.Status)
	require.Len(t, ticket.PendingInteractions, 1)
	item := ticket.PendingInteractions[0]
	assert.Equal(t, "q-b", item["requestId"])
	assert.Equal(t, "sub-b", item["submission_id"], "a foreign question keeps its own submission owner")
}

func TestInteractionPlainTurnHasNoSubmissionOwnership(t *testing.T) {
	s := newDetachedSession(t, "artifact")
	s.mgr = &Manager{}
	start := backlogLen(s)
	require.True(t, s.addInteraction(Interaction{ID: "q-plain", Kind: InteractionQuestions, Blocking: true}))
	created := eventsSince(t, s, start)
	require.Len(t, created, 1)
	_, hasID := created[0]["submission_id"]
	assert.False(t, hasID)

	// Reading or changing the active submission must not attribute a plain
	// waiter to it, in snapshots or later live events.
	s.mu.Lock()
	s.activeSubmission = "sub-other"
	s.mu.Unlock()
	_, ticket := s.TicketState("sub-other")
	require.Len(t, ticket.PendingInteractions, 1)
	_, hasID = ticket.PendingInteractions[0]["submission_id"]
	assert.False(t, hasID)

	start = backlogLen(s)
	s.expireInteractions("")
	expired := eventsSince(t, s, start)
	require.Len(t, expired, 1)
	_, hasID = expired[0]["submission_id"]
	assert.False(t, hasID)
}
