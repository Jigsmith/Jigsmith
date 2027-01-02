package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/momja/Jigsmith/internal/rendertoken"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestTrashRetentionDaysFromEnv(t *testing.T) {
	for raw, want := range map[string]int{"": 30, " 7 ": 7, "1": 1, "3650": 3650} {
		t.Setenv("TRASH_RETENTION_DAYS", raw)
		days, err := TrashRetentionDaysFromEnv()
		require.NoError(t, err)
		assert.Equal(t, want, days)
	}
	for _, bad := range []string{"0", "-1", "3651", "1.5", "30 days", "720h"} {
		t.Setenv("TRASH_RETENTION_DAYS", bad)
		_, err := TrashRetentionDaysFromEnv()
		require.ErrorContains(t, err, "TRASH_RETENTION_DAYS", bad)
	}
}

func (in twoOwnerInstance) send(t *testing.T, method, path, body string, c *http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(c)
	w := httptest.NewRecorder()
	in.ro.ServeHTTP(w, req)
	return w
}

func trashOf(t *testing.T, in grantedInstance, c *http.Cookie) []store.TrashedArtifact {
	t.Helper()
	w := in.send(t, "GET", "/api/trash", "", c)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var trash []store.TrashedArtifact
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &trash))
	return trash
}

func TestTrashLifecycle(t *testing.T) {
	in := newGrantedInstance(t)
	in.ro.cfg.TrashRetentionDays = 7
	path := "/api/artifacts/" + in.granted
	before := in.send(t, "GET", path, "", in.cookieOne).Body.String()
	assert.JSONEq(t, "[]", in.send(t, "GET", "/api/trash", "", in.cookieOne).Body.String())

	assert.Equal(t, 404, in.send(t, "DELETE", path, "", in.cookieTwo).Code, "a recipient may not delete")
	require.Equal(t, 204, in.send(t, "DELETE", path, "", in.cookieOne).Code)
	require.Equal(t, 404, in.send(t, "DELETE", path, "", in.cookieOne).Code)
	trash := trashOf(t, in, in.cookieOne)
	require.Len(t, trash, 1)
	assert.Equal(t, in.granted, trash[0].ID)
	assert.Equal(t, ownerOneTitle, trash[0].Title)
	assert.WithinDuration(t, time.Now().AddDate(0, 0, 7), trash[0].PurgeAt, time.Minute)

	assert.Empty(t, trashOf(t, in, in.cookieTwo), "a recipient does not see the owner's trash")
	item := "/api/trash/" + in.granted
	assert.Equal(t, 404, in.send(t, "POST", item+"/restore", "", in.cookieTwo).Code)
	assert.Equal(t, 404, in.send(t, "DELETE", item, "", in.cookieTwo).Code)

	require.Equal(t, 204, in.send(t, "POST", item+"/restore", "", in.cookieOne).Code)
	assert.Equal(t, before, in.send(t, "GET", path, "", in.cookieOne).Body.String())
	assert.Equal(t, 404, in.send(t, "DELETE", item, "", in.cookieOne).Code, "a stale page cannot erase a restored artifact")
	assert.Equal(t, 404, in.send(t, "POST", item+"/restore", "", in.cookieOne).Code)

	require.Equal(t, 204, in.send(t, "DELETE", path, "", in.cookieOne).Code)
	require.Equal(t, 204, in.send(t, "DELETE", item, "", in.cookieOne).Code)
	assert.Empty(t, trashOf(t, in, in.cookieOne))
	assert.Equal(t, 404, in.send(t, "POST", item+"/restore", "", in.cookieOne).Code)
}

// TestATrashedArtifactAnswersLikeOneThatNeverExisted asks every route that
// takes an artifact, as its owner and as somebody it was shared with. A new
// route is covered by being registered.
func TestATrashedArtifactAnswersLikeOneThatNeverExisted(t *testing.T) {
	in := newGrantedInstance(t)
	ctx := t.Context()
	seedProtectedPage(t, in.ro, in.ownerOne, in.granted)
	require.NoError(t, in.ro.cfg.Store.CreateTag(ctx, &store.Tag{ID: "tag", OwnerID: in.ownerOne, Name: "tag"}))
	bodies := map[string]string{
		"PATCH /api/artifacts/{artifactID}/":            `{"title":"written"}`,
		"PUT /api/artifacts/{artifactID}/state":         `{"key":"note","value":"written"}`,
		"POST /api/artifacts/{artifactID}/state/import": `{"note":"written"}`,
		"POST /api/artifacts/{artifactID}/origins":      `{"origin":"https://written.test","decision":"allow","source":"user"}`,
		"PUT /api/artifacts/{artifactID}/starred":       `{"starred":true}`,
		"PUT /api/artifacts/{artifactID}/widget":        `{"body":"written"}`,
		"PUT /api/artifacts/{artifactID}/relay-grant":   `{"allowed":true}`,
		"POST /api/artifacts/{artifactID}/duplicate":    `{"title":"written","request_id":"7f0c2f0e-3f83-4d5c-9a75-0d1f0a5d3c11"}`,
	}
	type request struct{ method, path, body string }
	var requests []request
	require.NoError(t, chi.Walk(in.ro.Mux, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if strings.Contains(route, "{artifactID}") && !strings.HasPrefix(route, "/api/trash/") {
			path := strings.NewReplacer("{artifactID}", "{id}", "{tagID}", "tag", "{seq}", "1", "{sessionID}", "s").Replace(route)
			if path != "/" {
				path = strings.TrimSuffix(path, "/")
			}
			requests = append(requests, request{method, path, bodies[method+" "+route]})
		}
		return nil
	}))
	for _, row := range appOriginGETOwnerScope {
		if strings.Contains(row.ownPath, "?") && strings.Contains(row.ownPath, "{id}") {
			requests = append(requests, request{"GET", row.ownPath, ""})
		}
	}
	requests = append(requests, request{"POST", "/api/shares", `{"artifact_id":"{id}"}`})

	answer := func(r request, id string, c *http.Cookie) (int, string) {
		w := in.send(t, r.method, strings.ReplaceAll(r.path, "{id}", id), strings.ReplaceAll(r.body, "{id}", id), c)
		return w.Code, strings.ReplaceAll(responseText(w), id, "{id}")
	}
	const ghost = "never-existed"
	// The control: while the artifact is live, its owner's reads find it.
	found := 0
	for _, r := range requests {
		if r.method == "GET" && !strings.HasSuffix(r.path, "/state/events") {
			live, _ := answer(r, in.granted, in.cookieOne)
			missing, _ := answer(r, ghost, in.cookieOne)
			if live < 400 && missing == 404 {
				found++
			}
		}
	}
	require.Greater(t, found, 25, "the fixture must be reachable, or the comparison below proves nothing")

	before := in.send(t, "GET", "/api/artifacts/"+in.granted+"?body=true", "", in.cookieOne).Body.String()
	require.Equal(t, 204, in.send(t, "DELETE", "/api/artifacts/"+in.granted, "", in.cookieOne).Code)
	for who, cookie := range map[string]*http.Cookie{"owner": in.cookieOne, "recipient": in.cookieTwo} {
		for _, r := range requests {
			t.Run(who+" "+r.method+" "+r.path, func(t *testing.T) {
				status, body := answer(r, in.granted, cookie)
				wantStatus, want := answer(r, ghost, cookie)
				assert.Equal(t, wantStatus, status)
				assert.Equal(t, want, body)
			})
		}
	}
	require.Equal(t, 204, in.send(t, "POST", "/api/trash/"+in.granted+"/restore", "", in.cookieOne).Code)
	assert.Equal(t, before, in.send(t, "GET", "/api/artifacts/"+in.granted+"?body=true", "", in.cookieOne).Body.String())
	state, err := in.ro.cfg.Store.GetState(ctx, store.OwnerID(in.ownerOne), in.granted, store.ViewerID(in.ownerOne))
	require.NoError(t, err)
	assert.Equal(t, map[string]string{"note": ownerOneState}, state)
}

func TestTrashedArtifactLeavesEveryListing(t *testing.T) {
	in := newGrantedInstance(t)
	require.NoError(t, in.ro.cfg.Store.SetArtifactStarred(t.Context(), store.ViewerID(in.ownerOne), in.granted, true))
	paths := []string{"/", "/search?q=" + ownerOneTitle, "/shared", "/activity", "/partials/gallery-grid",
		"/partials/gallery-grid/search?q=" + ownerOneTitle, "/partials/gallery-grid/shared", "/partials/gallery-grid/shared-by-me",
		"/partials/gallery-grid/activity", "/api/artifacts", "/api/artifacts?q=" + ownerOneBody}
	lists := func(path string) bool {
		return strings.Contains(in.get(t, path, in.cookieOne).Body.String(), in.granted) ||
			strings.Contains(in.get(t, path, in.cookieTwo).Body.String(), in.granted)
	}
	for _, path := range paths {
		require.True(t, lists(path), "%s must list the artifact while it is live", path)
	}
	require.Equal(t, 204, in.send(t, "DELETE", "/api/artifacts/"+in.granted, "", in.cookieOne).Code)
	for _, path := range paths {
		assert.False(t, lists(path), path)
	}
	require.Equal(t, 204, in.send(t, "POST", "/api/trash/"+in.granted+"/restore", "", in.cookieOne).Code)
	for _, path := range paths {
		assert.True(t, lists(path), "%s must list it again", path)
	}
}

// A render URL or public link somebody already holds stops working too, and
// the same one works again after a restore.
func TestTrashedArtifactStopsRendering(t *testing.T) {
	in := newGrantedInstance(t)
	link, err := in.ro.cfg.Store.CreateAnonymousLink(t.Context(), in.ownerOne, in.granted)
	require.NoError(t, err)
	token := func(scope string) string {
		return "?" + rendertoken.Param + "=" + in.ro.tokens.Mint(scope, in.ownerOne)
	}
	urls := []string{
		"/a/" + in.granted + token(in.granted),
		"/a/" + in.granted + "/versions/1" + token(rendertoken.VersionScope(in.granted, 1)),
		"/w/" + in.granted + token(in.granted),
		"/s/" + link.ID,
		"/s/" + link.ID + "/widget",
	}
	check := func(want int) {
		t.Helper()
		for _, url := range urls {
			assert.Equal(t, want, renderGet(t, in.ro, "https://render.test"+url).Code, url)
		}
	}
	check(200)
	require.Equal(t, 204, in.send(t, "DELETE", "/api/artifacts/"+in.granted, "", in.cookieOne).Code)
	check(404)
	assert.Equal(t, in.get(t, "/s/missing", nil).Code, in.get(t, "/s/"+link.ID, nil).Code)
	require.Equal(t, 204, in.send(t, "POST", "/api/trash/"+in.granted+"/restore", "", in.cookieOne).Code)
	check(200)
}

func TestConnectedAgentCannotReachTheTrash(t *testing.T) {
	r := newTestRouter(t)
	id := createArtifact(t, r, map[string]any{"title": "Seen by agents", "body": "x"})
	r.cfg.MCPURL = "https://agents.example.test/mcp"
	token := issueAgentGrant(t, r, "agent").Token
	require.Equal(t, 200, doWithToken(t, r, "GET", "/api/artifacts/"+id, token, nil).Code)
	assert.Equal(t, 403, doWithToken(t, r, "DELETE", "/api/artifacts/"+id, token, nil).Code)
	require.Equal(t, 204, deleteArtifactReq(t, r, id).Code)

	assert.Equal(t, 404, doWithToken(t, r, "GET", "/api/artifacts/"+id, token, nil).Code)
	assert.Equal(t, 404, doWithToken(t, r, "PATCH", "/api/artifacts/"+id, token, map[string]string{"title": "written"}).Code)
	assert.NotContains(t, doWithToken(t, r, "GET", "/api/artifacts?q=agents", token, nil).Body.String(), id)
}

func TestPurgeErasesExpiredArtifactsAndTheirBytes(t *testing.T) {
	r, blobs := newTestRouterWithBlobDir(t)
	id := createArtifact(t, r, map[string]any{"title": "Expiring", "body": "bytes"})
	used := storageUsed(t, r)
	require.Equal(t, 204, deleteArtifactReq(t, r, id).Code)
	require.Equal(t, used, storageUsed(t, r), "the trash counts toward storage")

	r.purgeTrash(t.Context(), time.Now().AddDate(0, 0, 29))
	files, err := os.ReadDir(blobs)
	require.NoError(t, err)
	require.Len(t, files, 1, "not before its date")

	r.purgeTrash(t.Context(), time.Now().AddDate(0, 0, 31))
	files, err = os.ReadDir(blobs)
	require.NoError(t, err)
	assert.Empty(t, files)
	assert.Zero(t, storageUsed(t, r))
	assert.JSONEq(t, "[]", doJSON(t, r, "GET", "/api/trash", nil).Body.String())
}

// What expired while the server was off is erased when it starts.
func TestTrashPurgeRunsAtStartup(t *testing.T) {
	r, blobs := newTestRouterWithBlobDir(t)
	id := createArtifact(t, r, map[string]any{"title": "Expired", "body": "bytes"})
	require.NoError(t, r.cfg.Store.TrashArtifact(t.Context(), defaultOwnerID, id, time.Now().Add(-time.Hour)))
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	r.StartTrashPurge(ctx)
	require.Eventually(t, func() bool {
		files, err := os.ReadDir(blobs)
		return err == nil && len(files) == 0
	}, 5*time.Second, 10*time.Millisecond)
}

func TestDuplicateReplayAfterItsCopyWasDeleted(t *testing.T) {
	r := newTestRouter(t)
	id := createArtifact(t, r, map[string]any{"title": "Original", "body": "x"})
	body := duplicateRequest("Copy")
	first := doJSON(t, r, "POST", "/api/artifacts/"+id+"/duplicate", body)
	require.Equal(t, 201, first.Code, first.Body.String())
	var copied struct{ ID string }
	require.NoError(t, json.Unmarshal(first.Body.Bytes(), &copied))
	require.Equal(t, 204, deleteArtifactReq(t, r, copied.ID).Code)
	assert.Equal(t, 404, doJSON(t, r, "POST", "/api/artifacts/"+id+"/duplicate", body).Code)
}

func TestSettingsShowsTheTrash(t *testing.T) {
	in := newGrantedInstance(t)
	page := in.get(t, "/settings", in.cookieOne).Body.String()
	assert.Contains(t, page, `id="trash"`)
	assert.Contains(t, page, "The trash is empty.")
	assert.Contains(t, page, "Deleted artifacts stay here for 30 days")

	require.Equal(t, 204, in.send(t, "DELETE", "/api/artifacts/"+in.granted, "", in.cookieOne).Code)
	for _, path := range []string{"/settings", "/partials/trash"} {
		own := in.get(t, path, in.cookieOne)
		require.Equal(t, 200, own.Code)
		assert.Equal(t, "no-store", own.Header().Get("Cache-Control"))
		assert.Contains(t, own.Body.String(), ownerOneTitle)
		assert.Contains(t, own.Body.String(), `data-trash-restore="`+in.granted+`"`)
		assert.Contains(t, own.Body.String(), "Will be deleted permanently")
		assert.NotContains(t, in.get(t, path, in.cookieTwo).Body.String(), ownerOneTitle, path)
	}
}

func TestPublicVisitorsCannotReachTheTrash(t *testing.T) {
	r := newTestRouter(t)
	id := createArtifact(t, r, map[string]any{"title": "Private trash", "body": "x"})
	require.Equal(t, 204, deleteArtifactReq(t, r, id).Code)
	cfg := r.cfg
	cfg.Public.Enabled = true
	public := NewRouter(cfg)
	for _, tc := range []struct{ method, path string }{
		{"GET", "/api/trash"}, {"GET", "/partials/trash"}, {"GET", "/settings"},
		{"POST", "/api/trash/" + id + "/restore"}, {"DELETE", "/api/trash/" + id},
	} {
		w := httptest.NewRecorder()
		public.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		assert.GreaterOrEqual(t, w.Code, 400, tc.path)
		assert.NotContains(t, w.Body.String(), "Private trash", tc.path)
	}
	trash, err := r.cfg.Store.ListTrash(t.Context(), defaultOwnerID)
	require.NoError(t, err)
	assert.Len(t, trash, 1)
}
