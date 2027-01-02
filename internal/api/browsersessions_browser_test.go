package api

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
	"github.com/stretchr/testify/require"

	"github.com/momja/Jigsmith/internal/chromium"
	"github.com/momja/Jigsmith/internal/chromium/chromiumtest"
)

// browserSessionsPage opens Settings as the fixture's "here" browser. Requests
// carry only the cookie, as a page's do on an instance with a login.
func browserSessionsPage(t *testing.T, f browserSessionsFixture) settingsPage {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { f.ro.ServeHTTP(w, r) }))
	t.Cleanup(srv.Close)
	f.ro.cfg.AppOrigin = srv.URL
	browser, err := chromium.New(chromiumtest.Start(t))
	require.NoError(t, err)
	tab := browserTab(t, browser)
	_, err = chromedp.Call(tab, network.SetCookie, network.SetCookieParams{Name: sessionCookieName, Value: f.cookies["here"].Value, URL: srv.URL})
	require.NoError(t, err)
	require.NoError(t, chromedp.Do(tab, chromedp.Navigate(srv.URL+"/settings")))
	page := settingsPage{t, tab}
	page.wait(`document.querySelectorAll('.browser-sessions li').length > 0 && !!window.htmx`)
	return page
}

func TestBrowserSessionsBrowser(t *testing.T) {
	t.Parallel()
	if testing.Short() {
		t.Skip("Chromium integration disabled in short test runs")
	}
	f := newBrowserSessionsFixture(t)
	page := browserSessionsPage(t, f)
	press := func(selector string) { page.eval(`document.querySelector(` + jsQuote(selector) + `).click()`) }
	row := `[data-browser-sessions-handle-param="` + f.handle("phone") + `"]`
	rows := func(n string) string { return `document.querySelectorAll('.browser-sessions li').length === ` + n }
	others := `[data-action="browser-sessions#confirm"]`
	dialog := `document.querySelector('#browser-sessions-dialog')`
	status := `document.querySelector('[data-browser-sessions-target="status"]').textContent`

	// A failed sign-out says so and leaves the list usable.
	page.eval(`window.realFetch = window.fetch; window.fetch = (url, options) => options?.method === 'DELETE' ? Promise.reject(new TypeError('offline')) : window.realFetch(url, options)`)
	press(row)
	page.wait(status + `.startsWith('Couldn’t sign out') && !document.querySelector('` + row + `').disabled`)
	require.True(t, f.signedIn("phone"))
	page.eval(`window.fetch = window.realFetch; document.querySelector('` + row + `').focus()`)

	press(row)
	page.wait(rows("2") + ` && ` + status + ` === 'Browser signed out.' && document.activeElement.id === 'browser-sessions-list'`)
	require.False(t, f.signedIn("phone"))
	require.True(t, f.signedIn("laptop"))

	press(others)
	page.wait(dialog + `.open && document.activeElement.matches('[data-modal-dismiss]')`)
	press(`#browser-sessions-dialog [data-modal-dismiss]`)
	page.wait(`!` + dialog + `.open`)
	require.True(t, f.signedIn("laptop"), "cancel signs nothing out")

	press(others)
	page.wait(dialog + `.open`)
	press(`[data-action="browser-sessions#endOthers"]`)
	page.wait(`!` + dialog + `.open && ` + rows("1") + ` && !document.querySelector('` + others + `')`)
	require.False(t, f.signedIn("laptop"))
	require.True(t, f.signedIn("here"))

	// Signed out from elsewhere, this page's next refresh goes to sign-in.
	require.NoError(t, f.ro.cfg.Store.DeleteSession(t.Context(), f.cookies["here"].Value))
	page.eval(`document.body.dispatchEvent(new CustomEvent('jigsmith:browser-sessions-changed'))`)
	require.Eventually(t, func() bool {
		return page.evalBool(`!document.querySelector('#browser-sessions')`)
	}, 10*time.Second, 50*time.Millisecond)
}
