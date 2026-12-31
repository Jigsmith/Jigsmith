package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/momja/Jigsmith/internal/agent"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestModifyPausedHistoryPromptKeepsMarkerOnlyForFiles(t *testing.T) {
	withFilesBody, withFilesType := modifyTestMultipart(t, map[string]any{
		"message": "read this file", "attachment_revision": 0,
		"attachments": []any{map[string]any{"file": 0}},
	}, []modifyTestFile{{name: "facts.csv", contentType: "text/csv", data: []byte("a,b\n1,2\n")}}, true)
	withFiles, err := parseModifyUploadHTTP(t, withFilesBody, withFilesType)
	require.NoError(t, err)
	var marked map[string]any
	require.NoError(t, json.Unmarshal(modifyPausedHistoryPrompt(withFiles), &marked))
	assert.Equal(t, true, marked["attachment_review_required"])
	assert.Equal(t, "read this file", marked["message"])

	plainBody, plainType := modifyTestMultipart(t, map[string]any{
		"message": "plain follow-up", "attachment_revision": 0,
		"attachments": []any{},
	}, nil, true)
	plain, err := parseModifyUploadHTTP(t, plainBody, plainType)
	require.NoError(t, err)
	var unmarked map[string]any
	require.NoError(t, json.Unmarshal(modifyPausedHistoryPrompt(plain), &unmarked))
	assert.NotContains(t, unmarked, "attachment_review_required")
	assert.Equal(t, "plain follow-up", unmarked["message"])
}

func TestModifyMultipartPausedHistoryMarksAttachedPromptForReview(t *testing.T) {
	h := newPiHarness(t)
	r := h.router
	r.cfg.ModifyAttachmentsEnabled = true
	artifactID := createArtifact(t, r, map[string]any{"title": "Paused files", "body": counterBody})
	sessionID := startSessionFor(t, r, artifactID)
	live := r.cfg.Agent.Get(defaultOwnerID, sessionID)
	require.NotNil(t, live)
	streamID := live.StreamID
	events, unsubscribe, _ := live.Subscribe()
	defer unsubscribe()

	csvMarker := "PAUSED_HISTORY_FILE_MARKER"
	response := modifyPromptMultipart(t, r, sessionID, streamID, "sub-paused-history-files", map[string]any{
		"message": "mock-ask-questions", "attachment_revision": 0,
		"attachments": []any{map[string]any{"file": 0}},
	}, []modifyTestFile{{name: "facts.csv", contentType: "text/csv", data: []byte("name\n" + csvMarker + "\n")}})
	require.Equal(t, http.StatusAccepted, response.Code, response.Body.String())

	awaitEvent(t, events, func(line string) bool {
		return strings.Contains(line, `"jigsmith_interaction"`) && strings.Contains(line, `"pending":true`)
	}, "the attached prompt to ask its question")
	r.cfg.Agent.ReapIdleBefore(time.Now().Add(time.Minute))
	select {
	case <-live.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("paused idle process did not exit")
	}

	turn := r.cfg.Agent.PausedTurns(defaultOwnerID, artifactID)[sessionID]
	require.NotNil(t, turn, "multipart admission must leave a paused History snapshot")
	var stored map[string]any
	require.NoError(t, json.Unmarshal(turn.Prompt, &stored))
	assert.Equal(t, true, stored["attachment_review_required"])
	assert.Equal(t, "mock-ask-questions", stored["message"])
	assert.NotContains(t, string(turn.Prompt), csvMarker, "paused History never stores uploaded file bytes")

	list := getPage(t, r, "/partials/agent-history?artifact="+artifactID)
	assert.Contains(t, list, `data-history-transcript="`+sessionID+`"`)
	transcript := getPage(t, r, "/partials/agent-transcript?artifact="+artifactID+"&session="+sessionID)
	assert.Contains(t, transcript, "mock-ask-questions")
	assert.NotContains(t, transcript, csvMarker)

	opened := doJSON(t, r, http.MethodPost, "/api/agent/sessions", map[string]string{
		"artifact_id": artifactID, "resume_session_id": sessionID, "history_question_stream": streamID,
	})
	require.Equal(t, http.StatusOK, opened.Code, opened.Body.String())
	var body struct {
		PausedQuestion struct {
			Prompt map[string]any `json:"prompt"`
		} `json:"paused_question"`
	}
	require.NoError(t, json.Unmarshal(opened.Body.Bytes(), &body))
	assert.Equal(t, true, body.PausedQuestion.Prompt["attachment_review_required"])
	assert.Equal(t, "mock-ask-questions", body.PausedQuestion.Prompt["message"])
	assert.NotContains(t, opened.Body.String(), csvMarker)
}

func TestSubmissionUnknownStatusIsNotAcceptance(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status string
	}{
		{name: "unknown", status: agent.SubmissionUnknown},
		{name: "pending", status: agent.SubmissionPending},
		{name: "missing", status: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodPost, "/api/agent/sessions/s/prompt", nil)
			writeSubmissionResult(w, req, nil, agent.SubmissionResult{ID: "sub-uncertain", Status: tc.status})
			require.Equal(t, http.StatusServiceUnavailable, w.Code)
			assert.Equal(t, tc.status, w.Header().Get(agentSubmissionStatusHeader))
			assert.NotContains(t, w.Body.String(), `"accepted"`)
		})
	}
	for _, status := range []string{agent.SubmissionAccepted, agent.SubmissionDone, agent.SubmissionStopped, agent.SubmissionFailed} {
		t.Run(status, func(t *testing.T) {
			w := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodPost, "/api/agent/sessions/s/prompt", nil)
			writeSubmissionResult(w, req, nil, agent.SubmissionResult{ID: "sub-accepted", Status: status})
			require.Equal(t, http.StatusAccepted, w.Code)
			assert.Equal(t, status, w.Header().Get(agentSubmissionStatusHeader))
			assert.Contains(t, w.Body.String(), `"accepted":true`)
		})
	}
}

func TestModifyPausedQuestionAfterCallerLossKeepsHistoryAndTicketPaused(t *testing.T) {
	h := newPiHarnessWith(t, false, mockGuardrail)
	r := h.router
	r.cfg.ModifyAttachmentsEnabled = true
	artifactID := createArtifact(t, r, map[string]any{"title": "Paused after loss", "body": counterBody})
	sessionID := startSessionFor(t, r, artifactID)
	live := r.cfg.Agent.Get(defaultOwnerID, sessionID)
	require.NotNil(t, live)
	streamID := live.StreamID
	events, unsubscribe, _ := live.Subscribe()
	defer unsubscribe()

	entered, release := h.llm.holdGuard()
	released := false
	defer func() {
		if !released {
			release()
		}
	}()
	const submissionID = "sub-paused-after-caller-loss"
	body, contentType := modifyTestMultipart(t, map[string]any{
		"message": "mock-ask-questions", "attachment_revision": 0,
		"attachments": []any{map[string]any{"file": 0}},
	}, []modifyTestFile{{name: "facts.csv", contentType: "text/csv", data: []byte("name\nPAUSED_AFTER_LOSS_MARKER\n")}}, true)
	ctxA, cancelA := context.WithCancel(context.Background())
	defer cancelA()
	req := httptest.NewRequest(http.MethodPost,
		"/api/agent/sessions/"+sessionID+"/prompt?idle_only=1&stream_id="+streamID, bytes.NewReader(body))
	req = req.WithContext(ctxA)
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("Authorization", authHeader())
	req.Header.Set(agentSubmissionIDHeader, submissionID)
	response := httptest.NewRecorder()
	handlerDone := make(chan struct{})
	go func() {
		r.ServeHTTP(response, req)
		close(handlerDone)
	}()
	select {
	case <-entered:
	case <-time.After(30 * time.Second):
		t.Fatal("guard screen never started")
	}
	cancelA()
	select {
	case <-handlerDone:
	case <-time.After(5 * time.Second):
		t.Fatal("disconnected prompt did not return")
	}
	require.Equal(t, http.StatusServiceUnavailable, response.Code, response.Body.String())
	assert.Equal(t, agent.SubmissionUnknown, response.Header().Get(agentSubmissionStatusHeader))

	release()
	released = true
	seen := awaitEvent(t, events, func(line string) bool {
		return strings.Contains(line, `"jigsmith_interaction"`) && strings.Contains(line, `"pending":true`)
	}, "the paused question after detached acceptance")
	var interaction struct {
		RequestID    string `json:"requestId"`
		SubmissionID string `json:"submission_id"`
	}
	for _, line := range seen {
		if strings.Contains(line, `"jigsmith_interaction"`) {
			require.NoError(t, json.Unmarshal([]byte(line), &interaction))
		}
	}
	require.NotEmpty(t, interaction.RequestID)
	assert.Equal(t, submissionID, interaction.SubmissionID)
	require.Eventually(t, func() bool {
		_, _, ticket := modifyPromptTicketState(t, r, sessionID, streamID, submissionID)
		return ticket.Status == agent.SubmissionAccepted && len(ticket.PendingInteractions) > 0
	}, 10*time.Second, 20*time.Millisecond, "detached acceptance must be authoritative")

	r.cfg.Agent.ReapIdleBefore(time.Now().Add(time.Minute))
	select {
	case <-live.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("paused idle process did not exit")
	}
	turn := r.cfg.Agent.PausedTurns(defaultOwnerID, artifactID)[sessionID]
	require.NotNil(t, turn, "detached acceptance must keep the paused History snapshot")
	var stored map[string]any
	require.NoError(t, json.Unmarshal(turn.Prompt, &stored))
	assert.Equal(t, true, stored["attachment_review_required"])
	assert.Equal(t, "mock-ask-questions", stored["message"])
	assert.NotContains(t, string(turn.Prompt), "PAUSED_AFTER_LOSS_MARKER")

	ticketPath := "/api/agent/sessions/" + sessionID + "/ticket?since=0&submission_id=" + submissionID + "&artifact_id=" + artifactID
	matching := doJSON(t, r, http.MethodPost, ticketPath+"&stream_id="+streamID, nil)
	require.Equal(t, http.StatusNotFound, matching.Code, matching.Body.String())
	var paused struct {
		Code      string `json:"code"`
		StreamID  string `json:"stream_id"`
		RequestID string `json:"request_id"`
		Error     string `json:"error"`
	}
	require.NoError(t, json.Unmarshal(matching.Body.Bytes(), &paused))
	assert.Equal(t, "question_paused", paused.Code)
	assert.Equal(t, streamID, paused.StreamID)
	assert.Equal(t, interaction.RequestID, paused.RequestID)
	assert.NotEmpty(t, paused.Error)

	wrongTurn := doJSON(t, r, http.MethodPost, ticketPath+"&stream_id=wrong-stream", nil)
	require.Equal(t, http.StatusConflict, wrongTurn.Code, wrongTurn.Body.String())
	assert.NotContains(t, wrongTurn.Body.String(), "question_paused")
	var lost struct {
		ProcessLost bool `json:"process_lost"`
		Durable     bool `json:"durable"`
	}
	require.NoError(t, json.Unmarshal(wrongTurn.Body.Bytes(), &lost))
	assert.True(t, lost.ProcessLost)
	assert.False(t, lost.Durable)
}
