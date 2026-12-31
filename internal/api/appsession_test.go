package api

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/assert"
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
	return doWithCookie(f.t, f.ro, method, path, cookie, body)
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
	require.Equal(t, 200, f.appPage(cookie, "GET", "/api/artifacts/"+f.artifactTwo, nil).Code)
	require.Equal(t, 404, f.appPage(foreign, "GET", "/artifacts/"+f.artifactTwo, nil).Code)
	require.Contains(t, f.appPage(cookie, "GET", "/new", nil).Body.String(), `href="/mobile/templates"`)

	browser := f.appPage(f.cookieTwo, "GET", "/artifacts/"+f.artifactTwo, nil).Body.String()
	require.NotContains(t, browser, "/mobile/home-screen/", "a browser has no such screen")

	// As a bearer it is nothing: the page API and the mobile API both refuse.
	require.Equal(t, 403, doWithToken(t, f.ro, "GET", "/api/artifacts/", cookie.Value, nil).Code)
	require.Equal(t, 401, doWithToken(t, f.ro, "GET", mobileRoot+"/library", cookie.Value, nil).Code)

	require.Equal(t, 204, f.call(owner, "POST", "/logout", nil).Code)
	require.Equal(t, 302, f.appPage(cookie, "GET", "/artifacts/"+f.artifactTwo, nil).Code)
	require.Equal(t, 401, f.appPage(cookie, "GET", "/api/artifacts/"+f.artifactTwo, nil).Code)
}

// Every route is either in the web view's reach or listed here with nothing
// said for it. A new route fails until somebody decides.
func TestAppSessionReach(t *testing.T) {
	outside := map[string]bool{
		"/settings": true, "/profile": true, "/admin/users": true, "/connections": true, "/agent": true,
		"/partials/connections": true, "/partials/connection-artifacts": true, "/partials/agent-grants": true,
		"/partials/ai-permissions": true, "/partials/library-look": true, "/mobile/authorize": true,
		"/oauth/authorize": true, "/oauth/register": true, "/oauth/token": true,
		"/.well-known/oauth-authorization-server": true,
		"/api/devices": true, "/api/devices/{deviceID}": true, "/api/agent-grants": true,
		"/api/agent-grants/{grantID}": true, "/api/account": true, "/api/admin/users/": true,
		"/api/admin/users/{userID}": true, "/api/admin/connector-usage": true, "/api/agent/credential": true,
		"/api/agent/connections": true, "/api/connections": true, "/api/connections/{connectionID}": true,
		"/api/connections/{connectionID}/remove-unavailable": true, "/api/connections/{connectionID}/reconnect": true,
		"/api/connections/oauth/github/begin": true, "/api/connections/oauth/github/callback": true,
		"/api/connections/vendor/begin": true, "/api/connections/vendor/complete": true,
		// Served to anyone, so there is no session to limit.
		"/assets/*": true, "/manifest.json": true, "/favicon.ico": true, "/s/{shareID}": true,
		"/s/{shareID}/widget": true, "/api/settings/public": true,
	}
	readOnly := map[string]bool{"/api/library/look": true, "/api/agent/key": true}
	seen := map[string]bool{}
	f := newTwoOwnerInstance(t)
	require.NoError(t, chi.Walk(f.ro.Mux, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if len(route) >= len(mobileRoot) && route[:len(mobileRoot)] == mobileRoot || len(route) > 6 && route[:6] == "/auth/" {
			require.False(t, appPageAllows(method, route), route)
			return nil
		}
		seen[route] = true
		want := !outside[route] && (!readOnly[route] || method == "GET")
		assert.Equal(t, want, appPageAllows(method, route), "%s %s", method, route)
		return nil
	}))
	for route := range seen {
		delete(outside, route)
	}
	delete(outside, "/s/{shareID}/widget")
	for _, optional := range []string{"/oauth/authorize", "/oauth/register", "/oauth/token", "/.well-known/oauth-authorization-server"} {
		delete(outside, optional)
	}
	require.Empty(t, outside, "these routes no longer exist")
	for _, path := range []string{"/artifacts/%2e%2e/settings", "/artifacts/../settings", "/api/artifacts/..%2faccount", "//settings", "/artifacts//x"} {
		require.False(t, appPageAllows("GET", path), path)
	}
}
