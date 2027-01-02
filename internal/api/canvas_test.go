package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/momja/Jigsmith/internal/store"
)

func TestCanvasReadableArtifacts(t *testing.T) {
	in := newGrantedInstance(t)
	ctx := t.Context()
	other := seedOwnedArtifact(t, in.ro, in.ownerOne, "unlisted", "Link only", "other", "personal")
	_, err := in.ro.cfg.Store.CreateAnonymousLink(ctx, in.ownerOne, other)
	require.NoError(t, err)
	title := "My </script><script>alert(11)</script> & sketches"
	owned := seedOwnedArtifact(t, in.ro, in.ownerTwo, "sketchbook", title, "example", "state")
	seedSharedGallery(t, in, 27)

	index := func() map[string]canvasItem {
		page := in.get(t, "/canvas", in.cookieTwo)
		require.Equal(t, http.StatusOK, page.Code)
		assert.Equal(t, "no-store", page.Header().Get("Cache-Control"))
		body := page.Body.String()
		assert.NotContains(t, body, title)
		assert.NotContains(t, body, other)
		assert.NotContains(t, body, ownerOneState)
		assert.Empty(t, renderCredentialsIn(body), "a position needs no render token")
		_, rest, found := strings.Cut(body, `<script id="catalog" type="application/json">`)
		require.True(t, found)
		raw, _, _ := strings.Cut(rest, "</script>")
		var items []canvasItem
		require.NoError(t, json.Unmarshal([]byte(raw), &items))
		result := map[string]canvasItem{}
		for _, item := range items {
			result[item.ID] = item
		}
		assert.Len(t, result, len(items), "unique even when more than one page is present")
		return result
	}
	items := index()
	assert.Greater(t, len(items), galleryPageSize)
	assert.Equal(t, title, items[owned].Title)
	assert.True(t, items[in.granted].Glance)
	assert.NotContains(t, items, other)
	require.NoError(t, in.ro.cfg.Store.DeleteGrant(ctx, in.ownerOne, in.granted, in.ownerTwo))
	assert.NotContains(t, index(), in.granted)
	assert.Equal(t, http.StatusNotFound, in.get(t, "/artifacts/"+in.granted+"?canvas=1", in.cookieTwo).Code)
}

func TestCanvasWindowRetainsViewerScope(t *testing.T) {
	in := newGrantedInstance(t)
	path := "/artifacts/" + in.granted
	for _, tc := range []struct {
		cookie   *http.Cookie
		viewer   int64
		state    string
		readOnly bool
	}{
		{in.cookieOne, in.ownerOne, ownerOneState, false},
		{in.cookieTwo, in.ownerTwo, recipientState, true},
	} {
		page := in.get(t, path+"?canvas=1", tc.cookie)
		require.Equal(t, http.StatusOK, page.Code)
		assert.Equal(t, "no-store", page.Header().Get("Cache-Control"))
		body := page.Body.String()
		assert.Contains(t, body, "data-canvas-window")
		assert.NotContains(t, body, `id="pip"`)
		assert.NotContains(t, body, `id="share-panel"`)
		assert.NotContains(t, body, "gallery/modify-shell.")
		assert.Contains(t, body, `sandbox="allow-scripts allow-forms"`)
		assert.Contains(t, body, "const STATE_WRITABLE = true;")
		assert.Equal(t, tc.readOnly, strings.Contains(body, "const READ_ONLY = true;"))
		creds := renderCredentialsIn(body)
		require.Len(t, creds, 1)
		claims, err := in.ro.tokens.Verify(creds[0].token, in.granted)
		require.NoError(t, err)
		assert.Equal(t, in.ownerOne, claims.OwnerID)
		assert.Equal(t, tc.viewer, claims.ViewerID)
		assert.Contains(t, renderGet(t, in.ro, creds[0].url).Body.String(), tc.state)
	}
	normal := in.get(t, path, in.cookieOne).Body.String()
	assert.Contains(t, normal, `id="pip"`)
	assert.NotContains(t, normal, "data-canvas-window")
}

func TestCanvasRevisionTracksOnlyTheViewersRows(t *testing.T) {
	in := newGrantedInstance(t)
	ctx := t.Context()
	path := "/artifacts/" + in.granted
	revision := func(cookie *http.Cookie) string {
		t.Helper()
		request := httptest.NewRequest(http.MethodGet, path+"/widget/viewer/open", nil)
		request.AddCookie(cookie)
		request.Header.Set("HX-Request", "true")
		request.Header.Set("X-Jigsmith-Canvas", "true")
		response := httptest.NewRecorder()
		in.ro.ServeHTTP(response, request)
		require.Equal(t, http.StatusOK, response.Code)
		version := response.Header().Get("X-Jigsmith-Canvas-Revision")
		require.NotEmpty(t, version)
		viewer := in.get(t, path+"?canvas=1", cookie)
		require.Contains(t, viewer.Body.String(), `data-canvas-revision="`+version+`"`)
		return version
	}

	owner := revision(in.cookieOne)
	recipient := revision(in.cookieTwo)
	require.NotEqual(t, owner, recipient)
	require.NoError(t, in.ro.cfg.Store.SetStateAsViewer(ctx, store.ViewerID(in.ownerOne), in.granted, "note", "private"))
	assert.NotEqual(t, owner, revision(in.cookieOne))
	assert.Equal(t, recipient, revision(in.cookieTwo))

	require.NoError(t, in.ro.cfg.Store.UpdateArtifact(ctx, in.ownerOne, in.granted,
		map[string]any{"share_state_mode": store.ShareStateShared}))
	shared := revision(in.cookieTwo)
	require.NotEqual(t, recipient, shared)
	require.NoError(t, in.ro.cfg.Store.SetStateAsViewer(ctx, store.ViewerID(in.ownerOne), in.granted, "note", "shared"))
	assert.NotEqual(t, shared, revision(in.cookieTwo))
}
