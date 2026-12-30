package api

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestWorkbenchViewer(t *testing.T) {
	in := newGrantedInstance(t)
	owned := seedOwnedArtifact(t, in.ro, in.ownerTwo, "my-chart", "My chart", "dashboard", "my state")
	private := seedOwnedArtifact(t, in.ro, in.ownerOne, "private-chart", "Private chart", "dashboard", "private state")
	page := in.get(t, "/workbench", in.cookieTwo)
	require.Equal(t, http.StatusOK, page.Code)
	body := page.Body.String()
	assert.Contains(t, body, "/artifacts/"+owned+"?from=workbench")
	assert.NotContains(t, body, private)
	assert.Contains(t, body, "/artifacts/"+in.granted+"/widget/viewer/open")
	assert.Contains(t, body, "workbench.js")
	assert.NotContains(t, body, "controllers.js")
	assert.Equal(t, "no-store", page.Header().Get("Cache-Control"))

	require.NoError(t, in.ro.cfg.Store.SetArtifactStarred(t.Context(), store.ViewerID(in.ownerTwo), in.granted, true))
	fragment := func(q string) string {
		r := httptest.NewRequest(http.MethodGet, "/workbench?starred=1&q="+url.QueryEscape(q), nil)
		r.AddCookie(in.cookieTwo)
		r.Header.Set("X-Jigsmith-Workbench", "cards")
		w := httptest.NewRecorder()
		in.ro.ServeHTTP(w, r)
		require.Equal(t, http.StatusOK, w.Code)
		assert.NotContains(t, w.Body.String(), "<script")
		return w.Body.String()
	}
	starred := fragment(ownerOneTitle)
	assert.NotContains(t, starred, owned)
	assert.Contains(t, starred, in.granted)
	assert.NotContains(t, fragment("chart"), owned)
	require.NoError(t, in.ro.cfg.Store.DeleteGrant(t.Context(), in.ownerOne, in.granted, in.ownerTwo))
	assert.NotContains(t, fragment(ownerOneTitle), in.granted)

	seedSharedGallery(t, in, 26)
	first := in.get(t, "/workbench?q=chart&visible=480", in.cookieTwo).Body.String()
	assert.Equal(t, galleryPageSize, strings.Count(first, "<article "))
	assert.Contains(t, first, "/workbench?offset=24&amp;q=chart")
	second := in.get(t, "/workbench?offset=24&q=chart", in.cookieTwo).Body.String()
	assert.Contains(t, second, "/workbench?q=chart")
	assert.Equal(t, 3, strings.Count(second, "<article "))
}
