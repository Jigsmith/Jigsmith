package api

import (
	"bytes"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/require"
)

type issuedAppSession struct {
	Cookie       string `json:"cookie"`
	Value        string `json:"value"`
	Expires      int64  `json:"expires"`
	RenderOrigin string `json:"render_origin"`
}

func (f *homeFixture) appCookie(g store.MobileGrant) *http.Cookie {
	f.t.Helper()
	issued := homeJSON[issuedAppSession](f.t, f.call(g, "POST", "/web-session", nil), 200)
	require.Equal(f.t, f.ro.cfg.RenderOrigin, issued.RenderOrigin)
	require.LessOrEqual(f.t, issued.Expires, g.Device.Expires)
	return &http.Cookie{Name: issued.Cookie, Value: issued.Value}
}

func (f *homeFixture) appPage(cookie *http.Cookie, method, path string, body any) *httptest.ResponseRecorder {
	f.t.Helper()
	return f.pageFrom(f.ro.cfg.AppOrigin, cookie, method, path, body)
}

// pageFrom is a page of origin sending cookie, as WebKit does it: a write
// names the origin it came from.
func (f *homeFixture) pageFrom(origin string, cookie *http.Cookie, method, path string, body any) *httptest.ResponseRecorder {
	f.t.Helper()
	payload, err := json.Marshal(body)
	require.NoError(f.t, err)
	req := httptest.NewRequest(method, path, bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	if method != "GET" && origin != "" {
		req.Header.Set("Origin", origin)
	}
	req.AddCookie(cookie)
	w := httptest.NewRecorder()
	f.ro.ServeHTTP(w, req)
	return w
}

// The web view reads its own person's library, never a neighbour's, and stops
// the moment the device does.
func TestAppSessionBelongsToTheDevice(t *testing.T) {
	f := newHomeFixture(t)
	owner, stranger := f.pair(f.ownerTwo), f.pair(f.ownerOne)
	require.Equal(t, 403, doWithToken(t, f.ro, "POST", mobileRoot+"/web-session", owner.Widget.Access, nil).Code,
		"a widget cannot open pages")

	cookie, foreign := f.appCookie(owner), f.appCookie(stranger)
	page := f.appPage(cookie, "GET", "/artifacts/"+f.artifactTwo, nil)
	require.Equal(t, 200, page.Code)
	require.Contains(t, page.Body.String(), ownerTwoTitle)
	require.Contains(t, page.Body.String(), `href="/mobile/home-screen/`+f.artifactTwo+`"`)
	require.NotContains(t, page.Body.String(), "home-install-dialog")
	require.Contains(t, page.Body.String(), "viewport-fit=cover", "the app gives the page the whole screen")
	require.Equal(t, 200, f.appPage(cookie, "GET", "/api/artifacts/"+f.artifactTwo, nil).Code)
	require.Equal(t, 404, f.appPage(foreign, "GET", "/artifacts/"+f.artifactTwo, nil).Code)
	require.Contains(t, f.appPage(cookie, "GET", "/new", nil).Body.String(), `href="/mobile/templates"`)

	administrator := f.appCookie(stranger)
	admin := sessionCookieFor(t, f.ro.cfg.Store, f.ownerOne, "session-owner-one")
	require.Contains(t, f.appPage(admin, "GET", "/", nil).Body.String(), `href="/admin/users"`)
	require.NotContains(t, f.appPage(administrator, "GET", "/", nil).Body.String(), `href="/admin/users"`,
		"the app cannot open that page")

	browser := f.appPage(f.cookieTwo, "GET", "/artifacts/"+f.artifactTwo, nil).Body.String()
	require.NotContains(t, browser, "/mobile/home-screen/", "a browser has no such screen")
	require.NotContains(t, browser, "viewport-fit=cover")

	// A write has to come from the gallery's own pages.
	rename, renamed := "/api/artifacts/"+f.artifactTwo, map[string]string{"title": "Renamed"}
	for _, origin := range []string{"", "null", f.ro.cfg.RenderOrigin} {
		require.Equal(t, 401, f.pageFrom(origin, cookie, "PATCH", rename, renamed).Code, origin)
	}
	require.Equal(t, 200, f.appPage(cookie, "PATCH", rename, renamed).Code)

	// As a bearer it is nothing: the page API and the mobile API both refuse.
	require.Equal(t, 403, doWithToken(t, f.ro, "GET", "/api/artifacts/", cookie.Value, nil).Code)
	require.Equal(t, 401, doWithToken(t, f.ro, "GET", mobileRoot+"/library", cookie.Value, nil).Code)

	require.Equal(t, 204, f.call(owner, "POST", "/logout", nil).Code)
	require.Equal(t, 302, f.appPage(cookie, "GET", "/artifacts/"+f.artifactTwo, nil).Code)
	require.Equal(t, 401, f.appPage(cookie, "GET", "/api/artifacts/"+f.artifactTwo, nil).Code)
}

// Without a login every page holds the operator's token, except the app's.
func TestAppSessionWithoutLogin(t *testing.T) {
	ro, st := newLoginTestRouter(t, nil, nil)
	db := st.(*store.SQLiteStore)
	code, err := db.CreatePairingCode(t.Context(), ro.cfg.AppOrigin)
	require.NoError(t, err)
	grant, err := db.EnrollDevice(t.Context(), store.MobileEnrollment{Issuer: ro.cfg.AppOrigin, OwnerID: defaultOwnerID, Label: "iPhone", PairingCode: code})
	require.NoError(t, err)
	f := homeFixture{t: t, twoOwnerInstance: twoOwnerInstance{ro: ro}}
	cookie := f.appCookie(grant)

	require.Contains(t, doWithCookie(t, ro, "GET", "/new", nil, nil).Body.String(), ro.cfg.AuthToken)
	page := f.appPage(cookie, "GET", "/new", nil)
	require.Equal(t, 200, page.Code)
	require.Contains(t, page.Body.String(), `href="/mobile/templates"`)
	require.NotContains(t, page.Body.String(), ro.cfg.AuthToken)
	require.Equal(t, 200, f.appPage(cookie, "GET", "/api/artifacts/", nil).Code)

	require.NoError(t, db.RevokeDevice(t.Context(), defaultOwnerID, grant.Device.ID))
	require.Equal(t, 302, f.appPage(cookie, "GET", "/new", nil).Code)
	require.Equal(t, 401, f.appPage(cookie, "GET", "/api/artifacts/", nil).Code)
}

// A stream opened before the device was revoked ends soon after.
func TestAppSessionStreamsEndWithTheDevice(t *testing.T) {
	f := newHomeFixture(t)
	defer func(every time.Duration) { appSessionRecheck = every }(appSessionRecheck)
	appSessionRecheck = 5 * time.Millisecond
	device := f.pair(f.ownerTwo)
	req := httptest.NewRequest("GET", "/api/artifacts/"+f.artifactTwo+"/state/events", nil)
	req.AddCookie(f.appCookie(device))
	p, ok := f.ro.browserPrincipal(req)
	require.True(t, ok)
	req, end := f.ro.untilSignedOut(req.WithContext(withPrincipal(req.Context(), p)))
	defer end()
	time.Sleep(40 * time.Millisecond)
	require.NoError(t, req.Context().Err())
	require.NoError(t, f.ro.cfg.Store.RevokeDevice(t.Context(), f.ownerTwo, device.Device.ID))
	select {
	case <-req.Context().Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the stream outlived its device")
	}
}

// Everything the web view may call. A route added under a prefix it already
// reaches fails here until somebody decides that the app should have it too.
func TestAppSessionReach(t *testing.T) {
	listed, err := os.ReadFile("testdata/app_session_routes.txt")
	require.NoError(t, err)
	reached := map[string]bool{}
	f := newTwoOwnerInstance(t)
	require.NoError(t, chi.Walk(f.ro.Mux, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if appPageAllows(method, route) {
			reached[route+" "+method] = true
		}
		return nil
	}))
	require.Equal(t, strings.Split(strings.TrimSpace(string(listed)), "\n"), slices.Sorted(maps.Keys(reached)))
	for _, path := range []string{"/artifacts/%2e%2e/settings", "/artifacts/../settings", "/api/artifacts/..%2faccount", "//settings", "/artifacts//x"} {
		require.False(t, appPageAllows("GET", path), path)
	}
}
