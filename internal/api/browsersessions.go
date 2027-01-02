// The browsers signed in to an account, as its owner sees and ends them in
// Settings (Exh-n0cb). Only Jigsmith's own sessions appear here: a password or
// an identity provider starts one (startSession). Clerk keeps hosted sessions,
// and its profile lists and ends them.
package api

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/momja/Jigsmith/internal/messages"
	"github.com/momja/Jigsmith/internal/store"
)

// browserSession looks up the live session whose cookie r carries, or answers
// store.ErrNotFound. An instance that issues none recognizes none.
func (ro *Router) browserSession(r *http.Request) (*store.Session, error) {
	if ro.cfg.Clerk != nil || !ro.loginEnabled() {
		return nil, store.ErrNotFound
	}
	c, err := r.Cookie(sessionCookieName)
	if err != nil || c.Value == "" {
		return nil, store.ErrNotFound
	}
	return ro.cfg.Store.GetSession(r.Context(), c.Value)
}

// noteBrowserActive keeps a session's last-active time roughly current. Failing
// to does not refuse the request.
func (ro *Router) noteBrowserActive(r *http.Request, sess *store.Session) {
	browser, system := describeBrowser(r.UserAgent())
	if err := ro.cfg.Store.RecordSessionActivity(r.Context(), sess, browser, system); err != nil {
		slog.DebugContext(r.Context(), "record session activity", slog.String("err", err.Error()))
	}
}

// uaName is a name to show when a User-Agent contains token.
type uaName struct{ token, name string }

// Most browsers also claim to be Chrome or Safari, and Android claims Linux, so
// the more specific tokens come first.
var (
	uaBrowsers = []uaName{
		{"Edg", "Edge"}, {"OPR/", "Opera"}, {"SamsungBrowser/", "Samsung Internet"},
		{"Firefox/", "Firefox"}, {"FxiOS/", "Firefox"}, {"Chrome/", "Chrome"}, {"CriOS/", "Chrome"},
		{"Safari/", "Safari"},
	}
	uaSystems = []uaName{
		{"iPhone", "iPhone"}, {"iPad", "iPad"}, {"Android", "Android"}, {"Windows", "Windows"},
		{"Macintosh", "Mac"}, {"CrOS", "ChromeOS"}, {"Linux", "Linux"},
	}
)

// describeBrowser names the browser and system in a User-Agent, each empty when
// unrecognized. It returns only names listed above, never text from the header.
func describeBrowser(userAgent string) (browser, system string) {
	find := func(names []uaName) string {
		for _, n := range names {
			if strings.Contains(userAgent, n.token) {
				return n.name
			}
		}
		return ""
	}
	return find(uaBrowsers), find(uaSystems)
}

// browserName is how a session is listed, such as "Safari on iPhone".
func browserName(loc messages.Locale, sess store.Session) string {
	switch {
	case sess.Browser != "" && sess.System != "":
		return messages.Text(loc, "server.api.browsersessions.browserOnSystem", "browser", sess.Browser, "system", sess.System)
	case sess.System != "":
		return messages.Text(loc, "server.api.browsersessions.unknownOnSystem", "system", sess.System)
	default:
		return cmp.Or(sess.Browser, messages.Text(loc, "server.api.browsersessions.unknown"))
	}
}

// browserSessionsView is the Settings section. Hosted means Clerk keeps the
// sessions, so there are no rows to show.
type browserSessionsView struct {
	Hosted   bool
	Sessions []browserSessionView
}

// HasOthers reports whether there is anything to sign out from here.
func (v browserSessionsView) HasOthers() bool { return len(v.Sessions) > 1 }

// browserSessionView is one row. LastActive is empty when it was never recorded.
type browserSessionView struct {
	Handle, Name, SignedIn, LastActive string
	Current                            bool
}

// browserSessionsView returns nil for a request no person signed in to make.
func (ro *Router) browserSessionsView(r *http.Request) (*browserSessionsView, error) {
	if !sessionAuthed(r.Context()) {
		return nil, nil
	}
	if ro.cfg.Clerk != nil {
		return &browserSessionsView{Hosted: true}, nil
	}
	current, err := ro.browserSession(r)
	if errors.Is(err, store.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	sessions, err := ro.cfg.Store.ListSessions(r.Context(), current.UserID)
	if err != nil {
		return nil, err
	}
	loc := requestLocale(r)
	view := &browserSessionsView{}
	for _, sess := range sessions {
		row := browserSessionView{
			Handle: sess.Handle, Name: browserName(loc, sess), Current: sess.Handle == current.Handle,
			SignedIn: messages.Date(loc, sess.CreatedAt, messages.DateTimeUTC),
		}
		if !sess.LastActiveAt.IsZero() {
			row.LastActive = messages.Date(loc, sess.LastActiveAt, messages.DateTimeUTC)
		}
		if row.Current {
			view.Sessions = slices.Insert(view.Sessions, 0, row)
		} else {
			view.Sessions = append(view.Sessions, row)
		}
	}
	return view, nil
}

func (ro *Router) browserSessionsPartial(w http.ResponseWriter, r *http.Request) {
	view, err := ro.browserSessionsView(r)
	if err != nil {
		fragmentServerError(w, r, "list browser sessions", err)
		return
	}
	if view == nil || view.Hosted {
		fragmentNotFound(w, r)
		return
	}
	fragment, err := renderPage(requestLocale(r), "browserSessionsList", view)
	if err != nil {
		fragmentServerError(w, r, "render browser sessions", err)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	fmt.Fprint(w, fragment)
}

func (ro *Router) endBrowserSession(w http.ResponseWriter, r *http.Request) {
	ro.endBrowserSessions(w, r, func(current *store.Session) error {
		handle := urlParamID(r, "handle")
		if handle == current.Handle {
			return errCurrentSession
		}
		return ro.cfg.Store.EndSession(r.Context(), current.UserID, handle)
	})
}

func (ro *Router) endOtherBrowserSessions(w http.ResponseWriter, r *http.Request) {
	ro.endBrowserSessions(w, r, func(current *store.Session) error {
		return ro.cfg.Store.EndOtherSessions(r.Context(), current.UserID, current.Handle)
	})
}

// errCurrentSession refuses to end the session making the request. Signing out
// also clears this browser's cookies and saved pictures, so /auth/logout does it.
var errCurrentSession = errors.New("session is the current one")

// endBrowserSessions runs end for a person at a signed-in browser of their own.
// Like a device's, a browser's access is not for a token to manage, even one
// sent beside a cookie, nor for a page on a sibling subdomain, to which
// SameSite=Lax still gives the cookie.
func (ro *Router) endBrowserSessions(w http.ResponseWriter, r *http.Request, end func(current *store.Session) error) {
	current, err := ro.browserSession(r)
	if errors.Is(err, store.ErrNotFound) || r.Header.Get("Authorization") != "" || !ro.sameMobileOrigin(r) {
		writeError(w, http.StatusForbidden, messages.Text(requestLocale(r), "server.api.browsersessions.signIn"))
		return
	}
	if err == nil {
		err = end(current)
	}
	if errors.Is(err, errCurrentSession) {
		writeError(w, http.StatusConflict, messages.Text(requestLocale(r), "server.api.browsersessions.current"))
		return
	}
	if err != nil {
		serverError(w, r, "end browser session", err)
		return
	}
	ro.announceSignOut(current.UserID)
	w.WriteHeader(http.StatusNoContent)
}

// announceSignOut makes the account's open streams check their sessions now.
func (ro *Router) announceSignOut(userID int64) {
	ro.sessionFeed.Publish("", userID)
}

// sessionRecheck bounds how long a stream outlives a session that ended without
// an announcement: it expired, or an account was disabled or its password reset.
var sessionRecheck = 15 * time.Second

// untilSignedOut ends a long-lived response once the browser session it was
// opened with does. Every other request authenticates when it is made. Requests
// without one of our sessions are returned as they are. The returned function
// releases the watch.
func (ro *Router) untilSignedOut(r *http.Request) (*http.Request, context.CancelFunc) {
	if !sessionAuthed(r.Context()) || ro.cfg.Clerk != nil {
		return r, func() {}
	}
	ctx, end := context.WithCancel(r.Context())
	r = r.WithContext(ctx)
	signOuts := ro.sessionFeed.Subscribe("", ownerIDFromCtx(ctx))
	go func() {
		defer signOuts.Close()
		recheck := time.NewTicker(sessionRecheck)
		defer recheck.Stop()
		for {
			// Checked before the first wait too: the session may have ended
			// between authenticating this request and subscribing.
			if _, err := ro.browserSession(r); errors.Is(err, store.ErrNotFound) {
				end()
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-signOuts.C:
			case <-recheck.C:
			}
		}
	}()
	return r, end
}
