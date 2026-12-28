package api

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type failingAgentKeyStore struct{ Store }

func (failingAgentKeyStore) GetAgentKey(context.Context, int64) (*store.AgentKey, error) {
	return nil, errors.New("database is unavailable")
}

// An owner with no API key is told on arrival (Exh-z0gc): an unbuilt artifact
// otherwise looks like one still being built, with nothing sent to refuse.
func TestDetailPageSaysWhenTheAgentNeedsAKey(t *testing.T) {
	r := newTestRouter(t)
	r.cfg.Agent = &agent.Manager{}
	id := createArtifact(t, r, map[string]any{"title": "Water", "body": "<title>Water</title>"})
	const (
		notice = `id="modify-key-needed" class="banner banner-info" role="status"`
		link   = `id="modify-workspace" class="modify-workspace" href="/settings#agent"`
		action = `<a class="banner-action" href="/settings#agent">`
	)
	assertNeedsKey := func(needed bool, why string) {
		t.Helper()
		w := doJSON(t, r, "GET", "/artifacts/"+id, nil)
		require.Equal(t, http.StatusOK, w.Code)
		require.Contains(t, w.Body.String(), action, why)
		for _, element := range []string{notice, link} {
			require.Contains(t, w.Body.String(), element, why)
			if needed {
				assert.Contains(t, w.Body.String(), element+">", why)
			} else {
				assert.Contains(t, w.Body.String(), element+" hidden>", why)
			}
		}
	}

	assertNeedsKey(true, "no key is saved")

	real := r.cfg.Store
	r.cfg.Store = failingAgentKeyStore{real}
	assertNeedsKey(false, "a failed lookup is not a missing key")
	r.cfg.Store = real

	w := doJSON(t, r, "PUT", "/api/agent/key", map[string]string{"provider": "anthropic", "api_key": "sk-test"})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	assertNeedsKey(false, "a key is saved")

	require.Equal(t, http.StatusNoContent, doJSON(t, r, "DELETE", "/api/agent/key", nil).Code)
	enablePlatformMode(r)
	assertNeedsKey(false, "the instance supplies the key")
}
