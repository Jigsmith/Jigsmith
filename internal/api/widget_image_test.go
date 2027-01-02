package api

import (
	"context"
	"html"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/momja/Jigsmith/internal/render"
	"github.com/momja/Jigsmith/internal/rendertoken"
	"github.com/momja/Jigsmith/internal/store"
)

func TestGalleryWidgetImage(t *testing.T) {
	ro := newTestRouter(t)
	id := createTestArtifact(t, ro, "Calculator")
	const body = "<p>Static &amp; local</p>"
	require.Equal(t, http.StatusOK, putWidgetReq(t, ro, id, "<!doctype html>"+body).Code)
	require.NoError(t, ro.cfg.Store.SetState(context.Background(), 1, id, 1, "key", "PRIVATE-STATE"))
	page := getPage(t, ro, "/search")
	src := regexp.MustCompile(`class="card-widget-image" src="([^"]+)"`).FindStringSubmatch(page)
	require.Len(t, src, 2)
	assert.Regexp(t, `<img class="card-widget-image"[^>]* loading="lazy"`, page)
	src[1] = html.UnescapeString(src[1])
	assert.Contains(t, src[1], "&r=")
	assert.NotContains(t, page, "Static &amp; local")
	assert.Contains(t, page, `>Read glance for Calculator</button>`)
	assert.NotContains(t, page, "card-widget-frame")
	webkit := httptest.NewRequest("GET", "/search", nil)
	webkit.Header.Set("User-Agent", "Mozilla/5.0 AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15")
	response := httptest.NewRecorder()
	ro.ServeHTTP(response, webkit)
	assert.Contains(t, response.Body.String(), "card-widget-frame")
	assert.Contains(t, response.Body.String(), "data-widget-description hidden")
	assert.NotContains(t, response.Body.String(), "data-picture-session")
	assert.NotContains(t, response.Body.String(), "data-picture-key")
	assert.Contains(t, getPage(t, ro, "/partials/card-widget?artifact="+id), "card-widget-frame")

	request := func(target, dest, referrer string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", target, nil)
		r.Header.Set("Sec-Fetch-Dest", dest)
		r.Header.Set("Referer", referrer)
		w := httptest.NewRecorder()
		ro.RenderHandler(testRenderStore(ro)).ServeHTTP(w, r)
		return w
	}
	ref := ro.cfg.AppOrigin + "/"
	w := request(src[1], "image", ref)
	require.Equal(t, 200, w.Code)
	assert.Contains(t, w.Body.String(), body)
	for _, forbidden := range []string{"PRIVATE-STATE", "<script", "localStorage", "postMessage"} {
		assert.NotContains(t, w.Body.String(), forbidden)
	}
	assert.Equal(t, "image/svg+xml; charset=utf-8", w.Header().Get("Content-Type"))
	assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	assert.Equal(t, "no-referrer", w.Header().Get("Referrer-Policy"))
	assert.Equal(t, "nosniff", w.Header().Get("X-Content-Type-Options"))
	assert.Empty(t, w.Header().Get("Set-Cookie"))
	assert.Empty(t, w.Header().Get("Access-Control-Allow-Origin"))
	assert.Contains(t, w.Header().Get("Permissions-Policy"), "camera=()")
	assert.Equal(t, "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", w.Header().Get("Content-Security-Policy"))
	for _, dest := range []string{"", "document", "iframe", "empty"} {
		assert.Equal(t, 403, request(src[1], dest, ref).Code)
	}
	for _, origin := range []string{"", "https://other.test/", ro.cfg.RenderOrigin + "/"} {
		assert.Equal(t, 403, request(src[1], "image", origin).Code)
	}
	prefix := "/w/" + id
	assert.Equal(t, 404, renderGet(t, ro, strings.Replace(src[1], "/image?", "?", 1)).Code)
	for _, token := range []string{"", ro.tokens.Mint(id, defaultOwnerID), ro.tokens.MintFor(rendertoken.WidgetImageScope(id), defaultOwnerID, -time.Minute)} {
		assert.Equal(t, 404, request(prefix+"/image?t="+token, "image", ref).Code)
	}

	// A newly saved image and its copy keep their rendering hints across
	// a restart. The HTML still lives only on the render origin.
	cloned := duplicateResult(t, ro, id, duplicateRequest("Another calculator"))
	ro.widgetImages = render.WidgetImages{}
	restarted := getPage(t, ro, "/search")
	assert.Contains(t, restarted, prefix+"/image?")
	assert.Contains(t, restarted, "/w/"+cloned.ID+"/image?")

	// The token was minted before this edit. It cannot turn new script into
	// an image or cause the render origin to reply with executable HTML.
	require.Equal(t, 200, putWidgetReq(t, ro, id, "<p>New</p><script>void 0</script>").Code)
	w = request(src[1], "image", ref)
	assert.Equal(t, 406, w.Code)
	assert.Empty(t, w.Body.String())
	assert.Contains(t, getPage(t, ro, "/search"), "card-widget-frame")
}

func TestSharedGalleryImageRefresh(t *testing.T) {
	in := newGrantedInstance(t)
	ro := in.ro
	// Simulate a glance saved before blob keys carried an image hint.
	legacy := "legacy-glance"
	require.NoError(t, ro.putBlob(t.Context(), legacy, strings.NewReader("<!doctype html><p>Shared</p>")))
	_, err := ro.cfg.Store.CommitVersion(t.Context(), in.ownerOne, in.granted, store.VersionChange{WidgetBlobID: &legacy})
	require.NoError(t, err)
	// A first, ordinary frame render learns the static classification.
	initial := in.get(t, "/shared", in.cookieTwo)
	require.Contains(t, initial.Body.String(), "card-widget-frame")
	credentials := renderCredentialsIn(initial.Body.String())
	require.Len(t, credentials, 1)
	require.Equal(t, 200, renderGet(t, ro, credentials[0].url).Code)
	page := in.get(t, "/shared", in.cookieTwo)
	require.Contains(t, page.Body.String(), "card-widget-image")
	require.Contains(t, page.Body.String(), "data-widget-description")
	credentials = renderCredentialsIn(page.Body.String())
	require.Len(t, credentials, 1)
	image := credentials[0]
	require.Equal(t, rendertoken.WidgetImageScope(in.granted), image.scope())
	initialClaims, err := ro.tokens.Verify(image.token, image.scope())
	require.NoError(t, err)
	assert.Equal(t, in.ownerOne, initialClaims.OwnerID)
	assert.Equal(t, in.ownerTwo, initialClaims.ViewerID)
	result := image.fetch(t, ro)
	require.Equal(t, http.StatusOK, result.Code)
	assert.Contains(t, result.Body.String(), "<p>Shared</p>")
	assert.NotContains(t, result.Body.String(), recipientState)
	assert.NotContains(t, result.Body.String(), ownerOneState)

	refresh := func(site, dest string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", "/artifacts/"+in.granted+"/widget/viewer/open", nil)
		req.AddCookie(in.cookieTwo)
		req.Header.Set("Sec-Fetch-Dest", dest)
		req.Header.Set("Sec-Fetch-Site", site)
		if dest == "empty" {
			req.Header.Set("HX-Request", "true")
			req.Header.Set("X-Jigsmith-Preview", "true")
		}
		w := httptest.NewRecorder()
		ro.ServeHTTP(w, req)
		return w
	}
	for _, site := range []string{"same-origin", "cross-site"} {
		denied := refresh(site, "image")
		assert.Equal(t, http.StatusForbidden, denied.Code)
		assert.Empty(t, denied.Header().Get("Location"))
	}
	assert.Equal(t, http.StatusForbidden, refresh("cross-site", "empty").Code)
	w := refresh("same-origin", "empty")
	require.Equal(t, http.StatusOK, w.Code)
	assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	assert.Contains(t, w.Body.String(), `hx-get="/artifacts/`+in.granted+`/widget/viewer/open"`)
	assert.Contains(t, w.Body.String(), "data-widget-key")
	renewed := renderCredentialsIn(w.Body.String())
	require.Len(t, renewed, 1)
	require.Equal(t, image.scope(), renewed[0].scope())
	claims, err := ro.tokens.Verify(renewed[0].token, image.scope())
	require.NoError(t, err)
	assert.Equal(t, in.ownerOne, claims.OwnerID)
	assert.Equal(t, in.ownerTwo, claims.ViewerID)
	require.NoError(t, ro.cfg.Store.DeleteGrant(context.Background(), in.ownerOne, in.granted, in.ownerTwo))
	assert.Equal(t, http.StatusNotFound, refresh("same-origin", "empty").Code)
}

func TestStaticGlanceUsesOwnerThemeAfterAccessCheck(t *testing.T) {
	in := newGrantedInstance(t)
	ro := in.ro
	require.NoError(t, ro.cfg.Store.SetLibraryLook(t.Context(), store.OwnerID(in.ownerTwo), "studio"))
	for _, class := range []string{"exhibit-ui-v1", "jigsmith-ui-v1"} {
		body := `<!doctype html><main class="` + class + `"><p class="ex-widget">Shared</p></main>`
		_, err := ro.storeVersionContent(t.Context(), in.ownerOne, in.granted, body, true,
			store.VersionChange{Provenance: store.Provenance{Origin: store.VersionEdit}})
		require.NoError(t, err)
		page := in.get(t, "/shared", in.cookieTwo)
		require.Contains(t, page.Body.String(), "card-widget-image")
		require.NotContains(t, page.Body.String(), "data-picture-key")
		image := renderCredentialsIn(page.Body.String())[0]
		for look, ink := range map[string]string{"folio": "#2b2417", "grove": "#22301f"} {
			require.NoError(t, ro.cfg.Store.SetLibraryLook(t.Context(), store.OwnerID(in.ownerOne), look))
			got := image.fetch(t, ro)
			require.Equal(t, 200, got.Code)
			assert.Contains(t, got.Body.String(), "."+class)
			assert.Contains(t, got.Body.String(), "--ex-ink:"+ink)
			assert.NotContains(t, got.Body.String(), "<script")
		}
	}
}

func TestPortableGlancesCaptureInsideTheirThemeRenderer(t *testing.T) {
	in := newGrantedInstance(t)
	const body = `<!doctype html><main class="jigsmith-ui-v1"><p>Shared</p></main><script>document.dispatchEvent(new Event('jigsmith:glance-ready'))</script>`
	version, err := in.ro.storeVersionContent(t.Context(), in.ownerOne, in.granted, body, true,
		store.VersionChange{Provenance: store.Provenance{Origin: store.VersionEdit}})
	require.NoError(t, err)
	in.ro.widgetImages.Observe(version.WidgetBlobID, []byte(body))
	for _, tc := range []struct {
		path   string
		cookie *http.Cookie
	}{{"/search", in.cookieOne}, {"/shared", in.cookieTwo}} {
		page := in.get(t, tc.path, tc.cookie)
		require.Contains(t, page.Body.String(), "card-widget-frame")
		credentials := renderCredentialsIn(page.Body.String())
		require.Len(t, credentials, 1)
		doc := renderGet(t, in.ro, credentials[0].url)
		require.Contains(t, doc.Body.String(), `data-jigsmith-ui="v1"`)
		require.Contains(t, renderGet(t, in.ro, credentials[0].url+"&preview=1").Body.String(), "function galleryPreview(")
	}
}

func TestGalleryRefreshAfterWidgetOrAccessIsRemoved(t *testing.T) {
	in := newGrantedInstance(t)
	refresh := func(suffix string, cookie *http.Cookie, status int) {
		t.Helper()
		r := httptest.NewRequest(http.MethodGet, "/artifacts/"+in.granted+suffix, nil)
		r.Header.Set("HX-Request", "true")
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		r.AddCookie(cookie)
		w := httptest.NewRecorder()
		in.ro.ServeHTTP(w, r)
		require.Equal(t, status, w.Code)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
		if status == http.StatusNoContent {
			assert.Empty(t, w.Body.String())
			return
		}
		assert.Contains(t, w.Body.String(), `class="frag-error"`)
		assert.NotContains(t, w.Body.String(), "<html")
	}
	empty := ""
	_, err := in.ro.cfg.Store.CommitVersion(t.Context(), in.ownerOne, in.granted, store.VersionChange{WidgetBlobID: &empty})
	require.NoError(t, err)
	refresh("/widget/open", in.cookieOne, http.StatusNoContent)
	refresh("/widget/viewer/open", in.cookieTwo, http.StatusNoContent)
	require.NoError(t, in.ro.cfg.Store.DeleteGrant(t.Context(), in.ownerOne, in.granted, in.ownerTwo))
	refresh("/widget/viewer/open", in.cookieTwo, http.StatusNotFound)
	err = in.ro.cfg.Store.TrashArtifact(t.Context(), in.ownerOne, in.granted, time.Now().Add(time.Hour))
	require.NoError(t, err)
	refresh("/widget/open", in.cookieOne, http.StatusNotFound)
}

func TestGalleryPreviewOmitsCaptureFromShadowDocuments(t *testing.T) {
	in := newGrantedInstance(t)
	const ready = `<script>document.dispatchEvent(new Event('jigsmith:glance-ready'))</script>`
	for _, body := range []string{
		`<div><template shadowRootMode="closed">New</template>Old</div>` + ready,
		`<div>Old</div><script>document.querySelector('div').setHTMLUnsafe('New')</script>` + ready,
	} {
		_, err := in.ro.storeVersionContent(t.Context(), in.ownerOne, in.granted, "<!doctype html>"+body, true,
			store.VersionChange{Provenance: store.Provenance{Origin: store.VersionEdit}})
		require.NoError(t, err)
		page := in.get(t, "/shared", in.cookieTwo)
		credentials := renderCredentialsIn(page.Body.String())
		require.Len(t, credentials, 1)
		doc := renderGet(t, in.ro, credentials[0].url+"&preview=1")
		require.Equal(t, http.StatusOK, doc.Code)
		assert.Contains(t, doc.Body.String(), body)
		assert.NotContains(t, doc.Body.String(), "function galleryPreview(")
	}
}

func TestGalleryPreviewRequiresCurrentViewerAndAccess(t *testing.T) {
	in := newGrantedInstance(t)
	ro := in.ro
	id := in.granted
	const script = `<!doctype html><p>Shared preview</p><script>document.dispatchEvent(new Event('jigsmith:glance-ready'))</script>`
	_, err := ro.storeVersionContent(t.Context(), in.ownerOne, id, script, true,
		store.VersionChange{Provenance: store.Provenance{Origin: store.VersionEdit}})
	require.NoError(t, err)

	key := func(web string) string {
		t.Helper()
		m := regexp.MustCompile(`data-widget-key="([^"]+)"`).FindStringSubmatch(web)
		require.Len(t, m, 2)
		return m[1]
	}
	refresh := func(preview bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/artifacts/"+id+"/widget/viewer/open", nil)
		r.AddCookie(in.cookieTwo)
		r.Header.Set("HX-Request", "true")
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		if preview {
			r.Header.Set("X-Jigsmith-Preview", "true")
		}
		w := httptest.NewRecorder()
		ro.ServeHTTP(w, r)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
		return w
	}
	listing := in.get(t, "/shared", in.cookieTwo).Body.String()
	first := key(listing)
	assert.NotEqual(t, key(in.get(t, "/search", in.cookieOne).Body.String()), first)
	assert.NotContains(t, listing, recipientState)
	_, err = ro.tokens.Verify(first, id)
	require.Error(t, err, "a preview ID is not a credential")

	// Compare with the actual document, including the full query string.
	src := regexp.MustCompile(`class="card-widget-frame" src="([^"]+)"`).FindStringSubmatch(listing)
	require.Len(t, src, 2)
	location := html.UnescapeString(src[1])
	doc := renderGet(t, ro, location)
	require.Equal(t, 200, doc.Code)
	assert.Contains(t, doc.Body.String(), "function galleryPreview(")
	assert.Contains(t, doc.Body.String(), first)
	assert.Contains(t, doc.Body.String(), recipientState)
	assert.Equal(t, "no-store", doc.Header().Get("Cache-Control"))
	reader := refresh(false)
	require.Equal(t, http.StatusOK, reader.Code)
	assert.NotContains(t, reader.Body.String(), "data-widget-key")
	assert.NotContains(t, reader.Body.String(), "data-picture-key")
	assert.NotContains(t, reader.Body.String(), "preview=1")
	assert.NotContains(t, renderGet(t, ro, strings.TrimSuffix(location, "&preview=1")).Body.String(), "function galleryPreview(")

	require.NoError(t, ro.cfg.Store.SetState(t.Context(), store.OwnerID(in.ownerOne), id, store.ViewerID(in.ownerTwo), "note", "changed"))
	assert.Equal(t, first, key(refresh(true).Body.String()))
	require.NoError(t, ro.cfg.Store.UpdateArtifact(t.Context(), in.ownerOne, id,
		map[string]any{"share_state_mode": store.ShareStateShared}))
	shared := key(refresh(true).Body.String())
	assert.NotEqual(t, first, shared)
	// A frame fetched after a sharing change cannot populate the old entry.
	changed := renderGet(t, ro, location)
	assert.NotContains(t, changed.Body.String(), first)
	assert.Contains(t, changed.Body.String(), shared)
	assert.NotContains(t, changed.Body.String(), recipientState)

	_, err = ro.storeVersionContent(t.Context(), in.ownerOne, id, script+"<!-- changed -->", true,
		store.VersionChange{Provenance: store.Provenance{Origin: store.VersionEdit}})
	require.NoError(t, err)
	assert.Equal(t, shared, key(refresh(true).Body.String()))
	require.NoError(t, ro.cfg.Store.UpdateArtifact(t.Context(), in.ownerOne, id,
		map[string]any{"network_allowlist": []string{"https://data.example"}}))
	withNetwork := refresh(true).Body.String()
	assert.NotEqual(t, shared, key(withNetwork))
	assert.Contains(t, withNetwork, "data-picture-key")
	require.NoError(t, ro.cfg.Store.DeleteGrant(t.Context(), in.ownerOne, id, in.ownerTwo))
	gone := refresh(true)
	assert.Equal(t, http.StatusNotFound, gone.Code)
	assert.NotContains(t, gone.Body.String(), "data-widget-key")
	assert.NotContains(t, gone.Body.String(), "data-picture-key")
}

func TestGalleryPictureKeysAreScopedToAuthorizedListings(t *testing.T) {
	in := newGrantedInstance(t)
	ro, id := in.ro, in.granted
	save := func(body string) {
		t.Helper()
		_, err := ro.storeVersionContent(t.Context(), in.ownerOne, id, "<!doctype html>"+body, true,
			store.VersionChange{Provenance: store.Provenance{Origin: store.VersionEdit}})
		require.NoError(t, err)
	}
	const script = "<p>Report</p><script>document.dispatchEvent(new Event('jigsmith:glance-ready'))</script>"
	save(script)

	key := func(path string, cookie *http.Cookie) string {
		t.Helper()
		page := in.get(t, path, cookie)
		require.Equal(t, http.StatusOK, page.Code)
		require.Equal(t, "no-store", page.Header().Get("Cache-Control"))
		m := regexp.MustCompile(`data-picture-key="([A-Za-z0-9_-]{43})"`).FindStringSubmatch(page.Body.String())
		require.Len(t, m, 2)
		require.NotContains(t, page.Body.String(), cookie.Value)
		return m[1]
	}
	first := key("/shared", in.cookieTwo)
	assert.Equal(t, first, key("/partials/gallery-grid/shared", in.cookieTwo))
	require.NoError(t, ro.cfg.Store.SetState(t.Context(), store.OwnerID(in.ownerOne), id, store.ViewerID(in.ownerTwo), "note", "modified"))
	assert.Equal(t, first, key("/shared", in.cookieTwo))
	assert.NotEqual(t, first, key("/search", in.cookieOne))
	second := sessionCookieFor(t, ro.cfg.Store, in.ownerTwo, "another-recipient-login")
	assert.NotEqual(t, first, key("/shared", second))

	page := in.get(t, "/shared", in.cookieTwo).Body.String()
	assert.NotContains(t, page, "data-widget-key=\""+first+"\"")
	assert.NotContains(t, page, "data-picture-session=\""+first+"\"")
	render := regexp.MustCompile(`class="card-widget-frame" src="([^"]+)"`).FindStringSubmatch(page)
	require.Len(t, render, 2)
	url := html.UnescapeString(render[1])
	assert.NotContains(t, url, first)
	assert.NotContains(t, renderGet(t, ro, url).Body.String(), first)
	_, err := ro.tokens.Verify(first, id)
	assert.Error(t, err)
	save(script + "<!-- revision -->")
	assert.Equal(t, first, key("/shared", in.cookieTwo))
	require.NoError(t, ro.cfg.Store.UpdateArtifact(t.Context(), in.ownerOne, id,
		map[string]any{"network_unrestricted": true}))
	assert.NotEqual(t, first, key("/shared", in.cookieTwo))
	require.NoError(t, ro.cfg.Store.DeleteGrant(t.Context(), in.ownerOne, id, in.ownerTwo))
	assert.NotContains(t, in.get(t, "/shared", in.cookieTwo).Body.String(), "data-picture-key")
	save("<p>Eligible static</p>")
	assert.NotContains(t, in.get(t, "/search", in.cookieOne).Body.String(), "data-picture-key")
}

func TestGallerySessionCheckRevealsOnlyCurrentLogin(t *testing.T) {
	in := newGrantedInstance(t)
	check := func(cookie *http.Cookie) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(http.MethodHead, "/gallery/session", nil)
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		in.ro.ServeHTTP(w, r)
		return w
	}
	const header = "X-Jigsmith-Gallery-Session"
	for _, cookie := range []*http.Cookie{in.cookieOne, in.cookieTwo} {
		res := check(cookie)
		require.Equal(t, http.StatusNoContent, res.Code)
		require.Empty(t, res.Body.String())
		require.Equal(t, "no-store", res.Header().Get("Cache-Control"))
		tag := res.Header().Get(header)
		require.NotEmpty(t, tag)
		require.NotEqual(t, cookie.Value, tag)
		page := in.get(t, "/search", cookie).Body.String()
		require.Contains(t, page, `data-picture-session="`+tag+`"`)
	}
	assert.NotEqual(t, check(in.cookieOne).Header().Get(header), check(in.cookieTwo).Header().Get(header))
	require.NoError(t, in.ro.cfg.Store.DeleteSession(t.Context(), in.cookieOne.Value))
	for _, cookie := range []*http.Cookie{in.cookieOne, nil} {
		w := check(cookie)
		assert.Equal(t, http.StatusUnauthorized, w.Code)
		assert.Empty(t, w.Header().Get(header))
	}
}

func TestGalleryPictureKeysFollowTheClerkSession(t *testing.T) {
	ro, _ := newLoginTestRouter(t, nil, nil, func(c *Config) { c.Clerk = hostedLoginStub{} })
	req := httptest.NewRequest("GET", "https://app.test/search", nil)
	req.Header.Set("Test-Clerk-Subject", "clerk:viewer")
	owner, ok := ro.clerkSessionUser(req)
	require.True(t, ok)
	seedOwnedArtifact(t, ro, owner, "report", "Report", "Value", "saved")
	serve := func(session string) *httptest.ResponseRecorder {
		t.Helper()
		req.Header.Set("Test-Clerk-Session", session)
		w := httptest.NewRecorder()
		ro.ServeHTTP(w, req)
		return w
	}
	key := func(session string) string {
		t.Helper()
		page := serve(session)
		require.Equal(t, http.StatusOK, page.Code)
		m := regexp.MustCompile(`data-picture-key="([^"]+)"`).FindStringSubmatch(page.Body.String())
		require.Len(t, m, 2)
		return m[1]
	}
	first := key("sess_one")
	req.AddCookie(&http.Cookie{Name: "__session", Value: "renewed-token"})
	assert.Equal(t, first, key("sess_one"))
	assert.NotEqual(t, first, key("sess_two"))
	assert.NotContains(t, serve("").Body.String(), "data-picture-key")

	page := serve("sess_one").Body.String()
	m := regexp.MustCompile(`data-picture-session="([^"]+)"`).FindStringSubmatch(page)
	require.Len(t, m, 2)
	req.Header.Set("HX-Request", "true")
	req.Header.Set("X-Jigsmith-Gallery-Session", m[1])
	assert.Equal(t, http.StatusOK, serve("sess_one").Code)
	switched := serve("sess_two")
	assert.Equal(t, http.StatusUnauthorized, switched.Code)
	assert.Equal(t, "true", switched.Header().Get("HX-Refresh"))
	assert.NotContains(t, switched.Body.String(), "data-picture-key")
}
