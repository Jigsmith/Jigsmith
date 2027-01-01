package api

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/momja/Jigsmith/internal/agentrun"
)

func TestWorkerFailuresAreExplainedToThePerson(t *testing.T) {
	r := httptest.NewRequest(http.MethodPost, "/", nil)
	w := httptest.NewRecorder()
	writeAgentGatewayError(w, r, fmt.Errorf("write: %w", agentrun.ErrLost))
	assert.Equal(t, http.StatusBadGateway, w.Code)
	assert.Contains(t, w.Body.String(), "continue from History")

	w = httptest.NewRecorder()
	writeAgentGatewayError(w, r, fmt.Errorf("write to pi: %w", agentrun.ErrTooLarge))
	assert.Equal(t, http.StatusRequestEntityTooLarge, w.Code)
	assert.Contains(t, w.Body.String(), "Select fewer elements")

	w = httptest.NewRecorder()
	assert.True(t, writeInteractionResult(w, r, agentrun.ErrTooLarge))
	assert.Equal(t, http.StatusRequestEntityTooLarge, w.Code)
	assert.Contains(t, w.Body.String(), "Shorten it")

	w = httptest.NewRecorder()
	writeAgentGatewayError(w, r, errors.New("Pi said no"))
	assert.Contains(t, w.Body.String(), "Pi said no")
}
