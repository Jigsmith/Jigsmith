package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
	"github.com/momja/Jigsmith/internal/chromium"
	"github.com/momja/Jigsmith/internal/chromium/chromiumtest"
	"github.com/stretchr/testify/require"
)

func TestStorageUsageRingBrowser(t *testing.T) {
	r := newTestRouter(t)
	r.cfg.Entitlements = enforcing(1000)
	body := "<html>" + strings.Repeat("x", 237) + "</html>"
	created := doJSON(t, r, "POST", "/api/artifacts", map[string]any{
		"title": "Ring fixture", "body": body, "network_allowlist": []string{},
	})
	require.Equal(t, http.StatusCreated, created.Code)

	var ringRequests atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/partials/storage-usage" {
			ringRequests.Add(1)
		}
		r.ServeHTTP(w, req)
	}))
	defer app.Close()
	r.cfg.AppOrigin = app.URL

	browser, err := chromium.New(chromiumtest.Start(t))
	require.NoError(t, err)
	ctx, cancel, err := browser.Tab(context.Background())
	require.NoError(t, err)
	defer cancel()
	ctx, cancel = context.WithTimeout(ctx, 45*time.Second)
	defer cancel()

	setViewport := func(width, height int64, phone bool) {
		t.Helper()
		_, err := chromedp.Call(ctx, emulation.SetDeviceMetricsOverride, emulation.SetDeviceMetricsOverrideParams{Width: width, Height: height, DeviceScaleFactor: 1, Mobile: phone})
		require.NoError(t, err)
	}
	check := func(script, message string) {
		t.Helper()
		ok, err := chromedp.Run(ctx, chromedp.Evaluate[bool](script))
		require.NoError(t, err)
		require.True(t, ok, message)
	}

	// A phone loads the gallery, and even switches spaces through htmx, without
	// ever requesting or rendering the desktop ring.
	setViewport(390, 844, true)
	require.NoError(t, chromedp.Do(ctx, chromedp.Navigate(app.URL+"/"), chromedp.WaitVisible(chromedp.CSS(`.gallery-spaces`))))
	require.NoError(t, chromedp.Do(ctx, chromedp.Click(chromedp.CSS(`.gallery-spaces a[href="/search"]`)), chromedp.Poll[chromedp.Void](`location.pathname === "/search" && document.querySelector('.gallery-spaces [aria-current="page"]').getAttribute('href') === "/search"`)))
	require.NoError(t, chromedp.Do(ctx, chromedp.Sleep(250*time.Millisecond)))
	check(`document.querySelector('#gallery-rail-usage') !== null && getComputedStyle(document.querySelector('#gallery-rail-usage')).display === 'none' && document.querySelector('.gallery-usage-ring') === null`, "the phone carries no ring and hides the empty desktop slot")
	require.Zero(t, ringRequests.Load(), "a phone must never request the ring fragment")

	// Widening the same mobile page into the desktop layout reveals the slot
	// and loads the ring through htmx, without a reload.
	setViewport(1280, 800, false)
	require.NoError(t, chromedp.Do(ctx, chromedp.Poll[chromedp.Void](`document.querySelector('.gallery-usage-ring') !== null`, chromedp.WithPollingTimeout(5*time.Second))))
	check(`document.querySelector('.gallery-usage-ring').tagName === 'DIV' && document.querySelector('.gallery-usage-percent').textContent === '25%' && document.querySelector('.gallery-usage-ring').getAttribute('aria-label') === 'Storage: 250 B of 1,000 B used (25%)' && document.querySelector('.gallery-usage-value').getAttribute('stroke-dasharray') === '25 100'`, "the ring shows the storage fraction")
	check(`(() => {
  const rail = document.querySelector('.gallery-rail').getBoundingClientRect();
  const ring = document.querySelector('.gallery-usage-ring').getBoundingClientRect();
  return getComputedStyle(document.querySelector('.gallery-rail-usage')).display === 'block' &&
    ring.right <= rail.right && ring.right >= rail.right - 24 &&
    ring.left > rail.left && ring.width >= 44 && ring.height >= 44 &&
    ring.top >= document.querySelector('.gallery-spaces').getBoundingClientRect().bottom &&
    ring.bottom <= innerHeight && ring.bottom >= innerHeight - 64;
})()`, "the ring sits at the bottom right of the desktop rail")
	require.Positive(t, ringRequests.Load(), "desktop loads the ring with htmx")

	// Switching gallery spaces swaps the rail. The newly revealed slot must
	// fetch the ring again instead of leaving an empty corner on desktop.
	before := ringRequests.Load()
	require.NoError(t, chromedp.Do(ctx,
		chromedp.Evaluate[chromedp.Void](`window.oldRail = document.querySelector('.gallery-rail')`),
		chromedp.Click(chromedp.CSS(`.gallery-spaces a[href="/search"]`)),
		chromedp.Poll[chromedp.Void](`location.pathname === "/search" && document.querySelector('.gallery-rail') !== window.oldRail && document.querySelector('.gallery-usage-ring') !== null`, chromedp.WithPollingTimeout(5*time.Second))))
	require.Greater(t, ringRequests.Load(), before, "the swapped-in desktop rail loads the ring again")

	// Resizing back to phone hides it without a fresh request; the markup is
	// already in this desktop document.
	before = ringRequests.Load()
	setViewport(390, 844, true)
	check(`getComputedStyle(document.querySelector('.gallery-rail-usage')).display === 'none'`, "the phone layout hides a ring left by a desktop resize")
	require.Equal(t, before, ringRequests.Load())
}
