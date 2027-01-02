// The iPhone app's web view (Exh-x219). The app shows the gallery and artifact
// pages as they are, so it needs a page session without a second sign-in. It
// trades its device credential for one that is weaker than a login: it ends
// with the device, and reaches only what appPageAllows lists.
package api

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/store"
)

// appSessionCookie holds a store.MobileWebSession token.
const appSessionCookie = "jigsmith_app_session"

// mobileWebSession issues the cookie as data. The app puts it in the web
// view's own cookie store; its API client keeps none.
func (ro *Router) mobileWebSession(w http.ResponseWriter, r *http.Request) {
	session, err := ro.cfg.Store.CreateMobileWebSession(r.Context(), *principalFromCtx(r.Context()).Mobile)
	if err != nil {
		mobileError(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"cookie": appSessionCookie, "value": session.Token,
		"expires": session.Expires.Unix(), "render_origin": ro.cfg.RenderOrigin})
}

// browserPrincipal resolves the cookie a browser or the app's web view sent.
// A login wins: it is the stronger of the two and the one a person can see.
func (ro *Router) browserPrincipal(r *http.Request) (Principal, bool) {
	if owner, ok := ro.sessionUser(r); ok {
		return Principal{OwnerID: owner, Kind: PrincipalSession}, true
	}
	c, err := r.Cookie(appSessionCookie)
	if err != nil || !strings.HasPrefix(c.Value, store.MobileTokenPrefix+"web_") ||
		!appPageAllows(r.Method, r.URL.EscapedPath()) {
		return Principal{}, false
	}
	// SameSite=Lax still sends the cookie with a write from a sibling
	// subdomain, which may be where artifacts are rendered.
	if r.Method != http.MethodGet && r.Method != http.MethodHead && !ro.sameMobileOrigin(r) {
		return Principal{}, false
	}
	owner, device, err := ro.cfg.Store.AuthenticateMobileWeb(r.Context(), ro.cfg.AppOrigin, c.Value)
	if err != nil {
		return Principal{}, false
	}
	return Principal{OwnerID: owner, Kind: PrincipalSession, AppDevice: device}, true
}

// namePageDevice tells the agent which device's web view sent a request, so the
// work it starts ends when that device is signed out.
func namePageDevice(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		device := principalFromCtx(r.Context()).AppDevice
		next.ServeHTTP(w, r.WithContext(agent.WithPageDevice(r.Context(), device)))
	})
}

// fromApp reports whether the app's web view sent r. On an instance without a
// login such a page is still limited to its session: it is never handed the
// operator's token because that session ended.
func fromApp(r *http.Request) bool {
	_, err := r.Cookie(appSessionCookie)
	return err == nil
}

// appSessionRecheck bounds how long an open stream outlives its device.
var appSessionRecheck = 15 * time.Second

// untilSignedOut ends a long-lived response once the device it was opened from
// is signed out or revoked. Other requests authenticate each time they are made.
func (ro *Router) untilSignedOut(r *http.Request) (*http.Request, context.CancelFunc) {
	if principalFromCtx(r.Context()).AppDevice == "" {
		return r, func() {}
	}
	ctx, end := context.WithCancel(r.Context())
	go func() {
		check := time.NewTicker(appSessionRecheck)
		defer check.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-check.C:
				if _, ok := ro.browserPrincipal(r); !ok {
					end()
				}
			}
		}
	}()
	return r.WithContext(ctx), end
}

// appPages and appPagePrefixes are everything the app's web view may ask for:
// the gallery, an artifact with its editor and agent, and what those pages
// load. Account settings, other devices, access for outside agents, provider
// keys, linked services and administration need a login in a real browser.
var (
	appPages = map[string]bool{
		"/": true, "/activity": true, "/search": true, "/shared": true, "/shared-by-me": true, "/new": true,
		"/gallery/session": true,
		"/api/artifacts":   true, "/api/home-templates": true, "/api/agent/sessions": true,
		"/api/collections": true, "/api/tags": true, "/api/shares": true,

		"/partials/gallery-grid": true, "/partials/card-widget": true, "/partials/capability-cluster": true,
		"/partials/network-warnings": true, "/partials/network-approval": true,
		"/partials/agent-connection-requests": true, "/partials/agent-history": true,
		"/partials/agent-transcript": true, "/partials/version-viewer": true, "/partials/edit-actions": true,
		"/partials/edit-versions": true, "/partials/edit-origins": true, "/partials/tag-panel": true,
		"/partials/asset-panel": true, "/partials/share-panel": true,
	}
	appPagePrefixes = []string{
		"/artifacts/", "/partials/gallery-grid/", "/mobile/open/",
		"/api/artifacts/", "/api/agent/sessions/", "/api/collections/", "/api/tags/", "/api/shares/",
	}
)

// appPageAllows is deny by default, so a route added later stays out of the
// app's reach until somebody lists it. No listed route needs an escaped path,
// and one could read differently here than where it is served.
func appPageAllows(method, escapedPath string) bool {
	if strings.ContainsAny(escapedPath, "%\\") || strings.Contains(escapedPath, "//") || strings.Contains(escapedPath, "/.") {
		return false
	}
	// The gallery's theme, and whether the account has a provider key. Both are
	// changed in Settings.
	if escapedPath == "/api/library/look" || escapedPath == "/api/agent/key" {
		return method == http.MethodGet
	}
	if appPages[escapedPath] || appPages[strings.TrimSuffix(escapedPath, "/")] {
		return true
	}
	for _, prefix := range appPagePrefixes {
		if strings.HasPrefix(escapedPath, prefix) {
			return true
		}
	}
	return false
}
