package api

import (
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
