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

func TestALostWorkerIsExplainedToThePerson(t *testing.T) {
	r := httptest.NewRequest(http.MethodPost, "/", nil)
	w := httptest.NewRecorder()
	writeAgentGatewayError(w, r, fmt.Errorf("write: %w", agentrun.ErrLost))
	assert.Equal(t, http.StatusBadGateway, w.Code)
	assert.Contains(t, w.Body.String(), "Open it again from History")

	w = httptest.NewRecorder()
	writeAgentGatewayError(w, r, errors.New("Pi said no"))
	assert.Contains(t, w.Body.String(), "Pi said no")
}
