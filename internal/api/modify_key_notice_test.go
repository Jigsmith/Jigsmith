package api

import (
	"net/http"
	"testing"

	"github.com/momja/Jigsmith/internal/agent"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// An owner with no API key is told on arrival (Exh-z0gc): an unbuilt artifact
// otherwise looks like one still being built, with nothing sent to refuse.
func TestDetailPageSaysWhenTheAgentNeedsAKey(t *testing.T) {
	r := newTestRouter(t)
	r.cfg.Agent = &agent.Manager{}
	id := createArtifact(t, r, map[string]any{"title": "Water", "body": "<title>Water</title>"})
	const (
		notice       = `id="modify-key-needed"`
		settingsLink = `href="/settings#agent">`
	)
	page := func() string {
		w := doJSON(t, r, "GET", "/artifacts/"+id, nil)
		require.Equal(t, http.StatusOK, w.Code)
		return w.Body.String()
	}

	without := page()
	assert.Contains(t, without, notice)
	assert.Contains(t, without, settingsLink)

	w := doJSON(t, r, "PUT", "/api/agent/key", map[string]string{"provider": "anthropic", "api_key": "sk-test"})
	require.Less(t, w.Code, http.StatusMultipleChoices, w.Body.String())
	with := page()
	assert.NotContains(t, with, notice)
	assert.Contains(t, with, `href="/settings#agent" hidden>`, "still offered if a session is refused")

	require.Less(t, doJSON(t, r, "DELETE", "/api/agent/key", nil).Code, http.StatusMultipleChoices)
	enablePlatformMode(r)
	assert.NotContains(t, page(), notice, "the instance supplies the key")
}
