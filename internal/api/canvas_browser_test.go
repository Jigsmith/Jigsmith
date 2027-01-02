package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"github.com/stretchr/testify/require"

	"github.com/momja/Jigsmith/internal/actionworker"
	"github.com/momja/Jigsmith/internal/chromium"
	"github.com/momja/Jigsmith/internal/chromium/chromiumtest"
	"github.com/momja/Jigsmith/internal/store"
)

func TestCanvasHostedRelayStartsOnceBrowser(t *testing.T) {
	t.Parallel()
	ro, st := newLoginTestRouter(t, nil, nil, func(c *Config) {
		c.Clerk = hostedLoginStub{}
		c.ClerkPublishableKey = "pk_test_canvas"
		c.AuthToken = ""
		c.Relay.Enabled = true
	})
	user, err := st.UpsertHostedUser(t.Context(), "clerk:canvas", "person@example.com", time.Now().UnixMilli())
	require.NoError(t, err)
	const id = "startup"
	const body = `<script>localStorage.setItem("visits", String(Number(localStorage.getItem("visits")) + 1))</script>`
	require.NoError(t, ro.cfg.Blob.Put(t.Context(), id, strings.NewReader(body)))
	require.NoError(t, st.PutArtifact(t.Context(), &store.Artifact{ID: id, OwnerID: user.ID, Title: "Visits", SourceBlobID: id, Tier: store.Tier1}))

	// Only the remote SDK is doubled. The real hosted page and relay
	// must not start the guest when the viewer module fails to load.
	var interrupted atomic.Bool
	var starts, writes atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/npm/") {
			w.Header().Set("Content-Type", "text/javascript")
			if strings.Contains(r.URL.Path, "clerk-js") {
				fmt.Fprint(w, clerkPlaceholderSDK)
			}
			return
		}
		if strings.HasSuffix(r.URL.Path, "/network-prompt.js") && !interrupted.Swap(true) {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.Method == http.MethodPut && r.URL.Path == "/api/artifacts/"+id+"/state" {
			writes.Add(1)
		}
		r.Header.Set("Test-Clerk-Subject", "clerk:canvas")
		ro.ServeHTTP(w, r)
	}))
	t.Cleanup(app.Close)
	ro.cfg.AppOrigin, ro.cfg.ClerkFrontendAPI = app.URL, app.URL
	render := ro.RenderHandler(testRenderStore(ro))
	frame := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Sec-Fetch-Dest") == "iframe" {
			starts.Add(1)
		}
		render.ServeHTTP(w, r)
	}))
	t.Cleanup(frame.Close)
	ro.cfg.RenderOrigin = frame.URL

	b := newModalBrowser(t, 390)
	b.run(chromedp.Navigate(app.URL+"/canvas"), chromedp.Click(chromedp.CSS(".launch")))
	b.wait(`!!document.querySelector('.window.failed')`)
	b.eval(`window.viewer = () => document.querySelector('.runner iframe').contentDocument`)
	b.check(`!!viewer().querySelector('#live-artifact-frame[data-relay-src]:not([src])')`)
	require.Zero(t, starts.Load())
	b.run(chromedp.Click(chromedp.CSS(".retry")))
	b.wait(`!!viewer()?.body?.hasAttribute('data-canvas-changed')`)
	b.check(`viewer().querySelector('meta[name="clerk-session-user"]').content === 'canvas' &&
		!!window.JigsmithClerk && viewer().defaultView.JigsmithClerk === window.JigsmithClerk`)
	require.EqualValues(t, 1, starts.Load())
	require.EqualValues(t, 1, writes.Load())
	state, err := st.GetState(t.Context(), store.OwnerID(user.ID), id, store.ViewerID(user.ID))
	require.NoError(t, err)
	require.Equal(t, "1", state["visits"])
}

func TestCanvasNetworkWarningsBrowser(t *testing.T) {
	t.Parallel()
	ro := newTestRouter(t)
	app := serveInferenceBrowser(t, ro, 0)
	id := createArtifact(t, ro, map[string]any{
		"title": "Weather", "body": `<script>fetch("https://weather.example.test", {mode:"no-cors"}).catch(() => {})</script>`,
	})
	b := newModalBrowser(t, 390)
	const warning = `!!viewer.querySelector('#net-modal[open] #net-warning-list [data-network-warning=no_cors]')`
	b.run(chromedp.Navigate(app.URL + "/artifacts/" + id))
	b.eval("window.viewer = document")
	b.wait(warning)
	b.run(chromedp.Navigate(app.URL+"/canvas"), chromedp.Click(chromedp.CSS(".launch")))
	b.wait(`!!document.querySelector('.window.full.ready:not(.moving) .runner iframe')`)
	b.eval("window.viewer = document.querySelector('.runner iframe').contentDocument")
	b.wait(warning)
}

func TestCanvasRestoredReviewBrowser(t *testing.T) {
	t.Parallel()
	ro := newTestRouter(t)
	withPlatformInference(t, ro)
	app := serveInferenceBrowser(t, ro, 0)
	saved := readLibrarySave(t, doWithToken(t, ro, "POST", "/api/artifacts", libraryGrantForSave(t, ro), map[string]any{
		"title": "Notes", "body": "<p>Draft</p>", "setup": map[string]any{"ai": map[string]string{"reason": "Summarize."}},
	}), http.StatusCreated)
	id := saved.Artifact.ID
	b := newModalBrowser(t, 390)
	b.run(chromedp.Navigate(app.URL + "/canvas"))
	// Simulate a saved layout with this window well outside the viewport.
	b.eval(fmt.Sprintf(`localStorage.setItem('jigsmith.canvas.v1.' + (document.documentElement.dataset.pictureSession || 'local'),
		JSON.stringify({items:[{id:%q, x:0, y:0, live:true}], fitted:false, camera:{x:0,y:1600,zoom:1}}))`, id))
	b.run(chromedp.Reload())
	b.wait(`document.querySelector('.window')?.getBoundingClientRect().bottom < 0`)
	b.check(`!document.querySelector('.runner iframe')`)
	// Framing a window under a modal must not consume the first review.
	b.eval(`document.getElementById('canvas-help').click(); document.getElementById('fit').click()`)
	b.wait(`!!document.querySelector('.window.ready .runner iframe')`)
	b.eval("window.viewer = document.querySelector('.runner iframe').contentDocument")
	b.wait(`!!viewer.querySelector('#live-artifact-frame[data-review-src]') && viewer.readyState === 'complete'`)
	b.check(`document.querySelector('#guide[open]') && !viewer.querySelector('dialog[open]')`)
	require.True(t, ownerReview(t, ro, id).NeedsReview())
	b.eval(`document.getElementById('guide').close()`)
	b.wait(`!!viewer.querySelector('#access-review[open] [data-kind=ai]') && !viewer.querySelector('#access-review [data-new]')`)
	require.False(t, ownerReview(t, ro, id).NeedsReview())
	// Panning a running document out of view must not unload or restart it.
	b.eval(`document.getElementById('stage').dispatchEvent(new WheelEvent('wheel', {deltaY:1600}))`)
	b.wait(`document.querySelector('.window').getBoundingClientRect().bottom < 0`)
	b.check(`document.querySelector('.runner iframe').contentDocument === viewer`)
}

// Run a real action, including discovery, worker and commit. The viewer
// must outlive an attempted return while the POST is still in flight.
func TestCanvasPendingActionBrowser(t *testing.T) {
	t.Parallel()
	ro, _ := newScopedTestRouter(t)
	id := hostedTracker(t, ro)
	approveTracker(t, ro, id)
	entered, release := make(chan struct{}, 1), make(chan struct{}, 1)
	worker := ro.cfg.Actions
	ro.cfg.Actions = actionFunc(func(ctx context.Context, call actionworker.Invocation) (json.RawMessage, error) {
		entered <- struct{}{}
		select {
		case <-release:
			return worker.Run(ctx, call)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	app := serveInferenceBrowser(t, ro, 0)
	browser, err := chromium.New(chromiumtest.Start(t))
	require.NoError(t, err)
	tab := browserTab(t, browser)
	defer close(release)
	b := connectionBrowser{t, tab}
	b.run(chromedp.Navigate(app.URL+"/canvas"), chromedp.Click(chromedp.CSS(".launch")))
	b.wait("!!document.querySelector('.window.full.ready:not(.moving) .runner iframe')")
	viewers, err := chromedp.Run(tab, chromedp.Nodes(chromedp.CSS(".runner iframe"), chromedp.AtLeast(1)))
	require.NoError(t, err)
	frames, err := chromedp.Run(tab, chromedp.Nodes(chromedp.CSS("#live-artifact-frame"),
		chromedp.FromNode(viewers[0]), chromedp.AtLeast(1)))
	require.NoError(t, err)
	guest := frames[0]
	b.run(chromedp.SetValue(chromedp.CSS("#km"), "3", chromedp.FromNode(guest)),
		chromedp.Click(chromedp.CSS("#runForm button[type=submit]"), chromedp.FromNode(guest)))
	select {
	case <-entered:
	case <-time.After(8 * time.Second):
		t.Fatal("the run never reached the worker")
	}
	b.run(chromedp.Click(chromedp.CSS(".back")))
	b.wait("!document.querySelector('#notice').hidden && !!document.querySelector('.window.full')")
	release <- struct{}{}
	// A cold action worker can spend up to 20 extra seconds compiling Wasm.
	// Start the short UI check once the viewer has seen the saved change.
	b.run(chromedp.Poll[chromedp.Void](
		"document.querySelector('.runner iframe').contentDocument.body.hasAttribute('data-canvas-changed')",
		chromedp.WithPollingTimeout(30*time.Second)))
	waitRuns(t, tab, guest, 1, "the retained form receives the action receipt")
	b.run(chromedp.Click(chromedp.CSS(".back")))
	b.wait("!document.querySelector('.window')")
}

func TestCanvasAccountReviewBrowser(t *testing.T) {
	t.Parallel()
	ro, _ := managedSignInFixture(t)
	setup := artifactAccountSetup(t, ro, "team-calendar")
	saveCalendarAccount(t, ro, "work", "Work")
	saveCalendarAccount(t, ro, "personal", "Personal")
	require.NoError(t, ro.cfg.Store.(*store.SQLiteStore).MarkVendorConnectionReconnect(t.Context(), 1, "personal"))
	app := serveInferenceBrowser(t, ro, 0)
	browser, err := chromium.New(chromiumtest.Start(t))
	require.NoError(t, err)
	tab := browserTab(t, browser)
	b := connectionBrowser{t, tab}
	b.run(chromedp.Navigate(app.URL+"/canvas"), chromedp.Click(chromedp.CSS(".launch")))
	b.wait("!!document.querySelector('.window.full.ready:not(.moving) .runner iframe')")
	b.run(chromedp.Evaluate[chromedp.Void]("window.viewer = document.querySelector('.runner iframe').contentDocument"))
	b.wait(`!!viewer.querySelector('#access-review[open] [aria-label="Review Work"]') &&
		!viewer.querySelector('#access-review [data-new], #access-review button:disabled')`)
	// Observe the native destination after the real Stimulus handler,
	// without leaving a sign-in tab open in the test browser.
	for _, label := range []string{"Review Work", "Reconnect Personal"} {
		b.wait(fmt.Sprintf(`!!viewer.querySelector('#access-review [aria-label="%s"]')`, label))
		b.run(chromedp.Evaluate[chromedp.Void](fmt.Sprintf(`{
			const link = viewer.querySelector('#access-review [aria-label="%s"]');
			viewer.addEventListener('click', event => event.preventDefault(), {once:true});
			link.click();
			window.destination = [link.target, link.rel, link.href];
		}`, label)))
		b.wait(fmt.Sprintf(`destination[0] === '_blank' && destination[1].includes('noopener') &&
			destination[2].includes(%q) && !!viewer.querySelector('#live-artifact-frame[data-review-src]') &&
			document.querySelector('.runner iframe').contentDocument === viewer`, setup.ArtifactID))
	}
}
