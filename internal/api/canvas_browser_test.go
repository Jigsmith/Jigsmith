package api

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"github.com/stretchr/testify/require"

	"github.com/momja/Jigsmith/internal/actionworker"
	"github.com/momja/Jigsmith/internal/chromium"
	"github.com/momja/Jigsmith/internal/chromium/chromiumtest"
	"github.com/momja/Jigsmith/internal/store"
)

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
	waitRuns(t, tab, guest, 1, "the retained form receives the action receipt")
	b.wait("document.querySelector('.runner iframe').contentDocument.body.hasAttribute('data-canvas-changed')")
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
