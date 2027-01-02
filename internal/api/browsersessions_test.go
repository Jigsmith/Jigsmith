package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/momja/Jigsmith/internal/agentscope"
	"github.com/momja/Jigsmith/internal/store"
)

const (
	iPhoneSafari  = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
	windowsChrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

func TestDescribeBrowser(t *testing.T) {
	for _, tc := range []struct{ ua, browser, system string }{
		{iPhoneSafari, "Safari", "iPhone"},
		{windowsChrome, "Chrome", "Windows"},
		{windowsChrome + " Edg/131.0.0.0", "Edge", "Windows"},
		{"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0", "Firefox", "Mac"},
		{"Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36", "Samsung Internet", "Android"},
		{"Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1", "Chrome", "iPad"},
		{"Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "Chrome", "ChromeOS"},
		{"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148", "", "iPhone"},
		{"", "", ""},
		{"<script>alert(1)</script>" + strings.Repeat("x", 1<<16), "", ""},
	} {
		browser, system := describeBrowser(tc.ua)
		require.Equal(t, []string{tc.browser, tc.system}, []string{browser, system}, tc.ua[:min(80, len(tc.ua))])
	}
}

// browserSessionsFixture has two accounts. ownerTwo is signed in on "here",
// "phone" and "laptop"; ownerOne on "foreign".
type browserSessionsFixture struct {
	twoOwnerInstance
	t       *testing.T
	cookies map[string]*http.Cookie
}

func newBrowserSessionsFixture(t *testing.T) browserSessionsFixture {
	t.Helper()
	in := newTwoOwnerInstance(t)
	f := browserSessionsFixture{in, t, map[string]*http.Cookie{"here": in.cookieTwo}}
	for name, sess := range map[string]store.Session{
		"phone":   {UserID: in.ownerTwo, Browser: "Safari", System: "iPhone"},
		"laptop":  {UserID: in.ownerTwo, Browser: "Chrome", System: "Windows"},
		"foreign": {UserID: in.ownerOne, Browser: "Firefox", System: "Linux"},
	} {
		sess.ID, sess.ExpiresAt = "credential-"+name, time.Now().Add(time.Hour)
		require.NoError(t, in.ro.cfg.Store.CreateSession(t.Context(), &sess))
		f.cookies[name] = &http.Cookie{Name: sessionCookieName, Value: sess.ID}
	}
	return f
}

func (f browserSessionsFixture) handle(name string) string {
	f.t.Helper()
	sess, err := f.ro.cfg.Store.GetSession(f.t.Context(), f.cookies[name].Value)
	require.NoError(f.t, err)
	return sess.Handle
}

func (f browserSessionsFixture) signedIn(name string) bool {
	f.t.Helper()
	return doWithCookie(f.t, f.ro, "GET", "/api/artifacts", f.cookies[name], nil).Code == 200
}

// end sends a sign-out as the page at the named browser would.
func (f browserSessionsFixture) end(name, path string, change ...func(*http.Request)) *httptest.ResponseRecorder {
	f.t.Helper()
	r := httptest.NewRequest("DELETE", "/api/browser-sessions"+path, nil)
	if name != "" {
		r.AddCookie(f.cookies[name])
	}
	r.Header.Set("Origin", f.ro.cfg.AppOrigin)
	for _, c := range change {
		c(r)
	}
	w := httptest.NewRecorder()
	f.ro.ServeHTTP(w, r)
	return w
}

func TestSettingsListsOnlyTheAccountsBrowsers(t *testing.T) {
	f := newBrowserSessionsFixture(t)
	for _, path := range []string{"/settings", "/partials/browser-sessions"} {
		w := doWithCookie(t, f.ro, "GET", path, f.cookies["here"], nil)
		require.Equal(t, 200, w.Code)
		require.Equal(t, "no-store", w.Header().Get("Cache-Control"))
		page := w.Body.String()
		require.Contains(t, page, "Safari on iPhone")
		require.Contains(t, page, "Chrome on Windows")
		require.Equal(t, 1, strings.Count(page, "This browser</span>"))
		require.NotContains(t, page, "Firefox on Linux")
		require.Contains(t, page, f.handle("phone"))
		require.NotContains(t, page, f.handle("here"), "this browser signs out with the Sign out button")
		for name, cookie := range f.cookies {
			require.NotContains(t, page, cookie.Value, name)
		}
	}
}

func TestSigningOutOneBrowser(t *testing.T) {
	f := newBrowserSessionsFixture(t)
	foreign := f.handle("foreign")
	require.Equal(t, 204, f.end("here", "/"+foreign).Code, "another account's browser looks like one already signed out")
	require.True(t, f.signedIn("foreign"))
	require.Equal(t, 204, f.end("here", "/unknown").Code)
	require.Equal(t, 409, f.end("here", "/"+f.handle("here")).Code)
	require.Equal(t, 204, f.end("here", "/"+f.cookies["phone"].Value).Code, "a credential is not a handle")
	require.True(t, f.signedIn("phone"))

	w := f.end("here", "/"+f.handle("phone"))
	require.Equal(t, 204, w.Code)
	require.Empty(t, w.Body.String())
	require.False(t, f.signedIn("phone"))
	require.True(t, f.signedIn("here"))
	require.True(t, f.signedIn("laptop"))
}

func TestSigningOutAllOtherBrowsers(t *testing.T) {
	f := newBrowserSessionsFixture(t)
	require.Equal(t, 204, f.end("here", "").Code)
	require.False(t, f.signedIn("phone"))
	require.False(t, f.signedIn("laptop"))
	require.True(t, f.signedIn("here"))
	require.True(t, f.signedIn("foreign"))
	require.Contains(t, doWithCookie(t, f.ro, "GET", "/settings", f.cookies["here"], nil).Body.String(), "No other browsers are signed in.")
}

func TestOnlyASignedInBrowserManagesBrowsers(t *testing.T) {
	f := newBrowserSessionsFixture(t)
	bearer := func(token string) func(*http.Request) {
		return func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+token) }
	}
	f.ro.cfg.AgentCredentials = agentscope.NewRegistry()
	f.ro.cfg.MCPURL = "https://mcp.test/mcp"
	pi, err := f.ro.cfg.AgentCredentials.Issue(f.ownerTwo, f.artifactTwo, "")
	require.NoError(t, err)
	grant := decodeIssuedAgentGrant(t, doWithCookie(t, f.ro, "POST", "/api/agent-grants", f.cookies["here"], map[string]string{"label": "Agent"}))
	tokens := map[string]string{
		"service": f.ro.cfg.AuthToken, "pi": pi.Token(), "agent grant": grant.Token,
		"mobile": store.MobileTokenPrefix + "app_0000", "none": "",
	}
	for _, path := range []string{"", "/" + f.handle("phone")} {
		for name, token := range tokens {
			code := f.end("", path, bearer(token)).Code
			require.True(t, code == 401 || code == 403, "%s %s: %d", name, path, code)
			if token != "" {
				require.Equal(t, 403, f.end("here", path, bearer(token)).Code, "%s beside a cookie", name)
			}
		}
		for _, origin := range []string{"", f.ro.cfg.RenderOrigin, "https://evil.test"} {
			require.Equal(t, 403, f.end("here", path, func(r *http.Request) {
				r.Header.Del("Origin")
				if origin != "" {
					r.Header.Set("Origin", origin)
				}
			}).Code, origin)
		}
	}
	for name, token := range tokens {
		r := httptest.NewRequest("GET", "/partials/browser-sessions", nil)
		bearer(token)(r)
		w := httptest.NewRecorder()
		f.ro.ServeHTTP(w, r)
		require.NotEqual(t, 200, w.Code, name)
		require.NotContains(t, w.Body.String(), "iPhone", name)
	}
	require.True(t, f.signedIn("phone"))
}

func TestSignInDescribesTheBrowserAndReplacesItsOldSession(t *testing.T) {
	ro, st := newLocalLoginRouter(t)
	old := runLocalLogin(t, ro)
	r := httptest.NewRequest("POST", "/auth/local", strings.NewReader("username="+testUsername+"&password="+testPassword))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.Header.Set("User-Agent", iPhoneSafari)
	r.AddCookie(old)
	w := httptest.NewRecorder()
	ro.ServeHTTP(w, r)
	require.Equal(t, 302, w.Code)
	sess, err := st.GetSession(t.Context(), cookiesFrom(w)[sessionCookieName].Value)
	require.NoError(t, err)
	require.Equal(t, "Safari", sess.Browser)
	require.Equal(t, "iPhone", sess.System)
	_, err = st.GetSession(t.Context(), old.Value)
	require.ErrorIs(t, err, store.ErrNotFound)
}

func TestHostedAndNoLoginBrowsersAreNotListed(t *testing.T) {
	hosted, _ := newLoginTestRouter(t, nil, nil, func(c *Config) {
		c.Clerk = hostedLoginStub{}
		c.ClerkPublishableKey = "pk_test_example"
		c.ClerkFrontendAPI = "https://example.clerk.accounts.dev"
	})
	call := func(method, path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, hosted.cfg.AppOrigin+path, nil)
		r.Header.Set("Test-Clerk-Subject", "clerk:someone")
		r.Header.Set("Origin", hosted.cfg.AppOrigin)
		w := httptest.NewRecorder()
		hosted.ServeHTTP(w, r)
		return w
	}
	page := call("GET", "/settings").Body.String()
	require.Contains(t, page, "choose Manage profile above and open Security")
	require.NotContains(t, page, "Sign out all other browsers")
	require.Equal(t, 404, call("GET", "/partials/browser-sessions").Code)
	require.Equal(t, 403, call("DELETE", "/api/browser-sessions").Code)

	open := newTestRouter(t)
	require.NotContains(t, doJSON(t, open, "GET", "/settings", nil).Body.String(), "browser-sessions-heading")
	require.Equal(t, 404, doJSON(t, open, "GET", "/partials/browser-sessions", nil).Code)
}

// closes waits for a stream to end well before its lifetime would end it.
func (s *stateStream) closes(t *testing.T) {
	t.Helper()
	require.Equal(t, "<closed>", s.next(t))
}

func TestSigningOutEndsOpenStateStreams(t *testing.T) {
	f := newBrowserSessionsFixture(t)
	srv := httptest.NewServer(f.ro)
	t.Cleanup(srv.Close)
	phone := openStateStream(t, srv, f.artifactTwo, f.cookies["phone"])
	laptop := openStateStream(t, srv, f.artifactTwo, f.cookies["laptop"])
	here := openStateStream(t, srv, f.artifactTwo, f.cookies["here"])

	require.Equal(t, 204, f.end("here", "/"+f.handle("phone")).Code)
	phone.closes(t)
	laptop.quiet(t, "only the phone was signed out")
	require.Equal(t, 204, f.end("here", "").Code)
	laptop.closes(t)
	here.quiet(t, "this browser stays signed in")
	doWithCookie(t, f.ro, "POST", "/auth/logout", f.cookies["here"], nil)
	here.closes(t)
}

// Sessions also end where this process is not told: an admin disables an
// account or resets its password, perhaps from the command line.
func TestStreamsNoticeASessionEndedElsewhere(t *testing.T) {
	old := sessionRecheck
	sessionRecheck = 10 * time.Millisecond
	t.Cleanup(func() { sessionRecheck = old })
	f := newBrowserSessionsFixture(t)
	r := httptest.NewRequest("GET", "/", nil)
	r.AddCookie(f.cookies["phone"])
	r, end := f.ro.untilSignedOut(r.WithContext(withPrincipal(r.Context(), Principal{OwnerID: f.ownerTwo, Kind: PrincipalSession})))
	defer end()
	require.NoError(t, r.Context().Err())
	require.NoError(t, f.ro.cfg.Store.DeleteSession(t.Context(), f.cookies["phone"].Value))
	select {
	case <-r.Context().Done():
		require.ErrorIs(t, r.Context().Err(), context.Canceled)
	case <-time.After(5 * time.Second):
		t.Fatal("the stream outlived its session")
	}
}

// The agent's stream authenticates itself, and its page is given a ticket too.
// One minted just before the sign-out must not reopen the stream.
func TestSigningOutEndsOpenAgentStreams(t *testing.T) {
	h := newAgentOwnerHarness(t)
	sess, err := h.router.cfg.Store.GetSession(t.Context(), h.ownerCookie.Value)
	require.NoError(t, err)
	w := doAs(t, h.router, "POST", h.path("/ticket"), h.ownerCookie, nil)
	require.Equal(t, 201, w.Code, w.Body.String())
	var minted struct {
		Ticket string `json:"sse_ticket"`
	}
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &minted))
	require.NotEmpty(t, minted.Ticket)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", h.server.URL+h.path("/events"), nil)
	require.NoError(t, err)
	req.AddCookie(h.ownerCookie)
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	require.Equal(t, 200, resp.StatusCode)

	other := sessionCookieFor(t, h.router.cfg.Store, sess.UserID, "session-other-browser")
	r := httptest.NewRequest("DELETE", "/api/browser-sessions/"+sess.Handle, nil)
	r.AddCookie(other)
	r.Header.Set("Origin", h.router.cfg.AppOrigin)
	w = httptest.NewRecorder()
	h.router.ServeHTTP(w, r)
	require.Equal(t, 204, w.Code, w.Body.String())

	_, err = io.Copy(io.Discard, resp.Body)
	require.NoError(t, err, "the server closes the stream")
	require.Equal(t, 401, openEventStream(t, h, "?ticket="+url.QueryEscape(minted.Ticket), h.ownerCookie))
}
