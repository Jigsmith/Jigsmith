package api

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
	"github.com/momja/Jigsmith/internal/chromium"
	"github.com/momja/Jigsmith/internal/chromium/chromiumtest"
	"github.com/momja/Jigsmith/internal/store"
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
	require.NoError(t, chromedp.Do(ctx,
		chromedp.Focus(chromedp.CSS(`[data-gallery-query]`)),
		chromedp.SendKeys(chromedp.CSS(`[data-gallery-query]`), "Ring"),
		chromedp.Poll[chromedp.Void](`new URLSearchParams(location.search).get('q') === 'Ring'`, chromedp.WithPollingTimeout(5*time.Second))))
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
		chromedp.Click(chromedp.CSS(`.gallery-spaces a[href="/shared"]`)),
		chromedp.Poll[chromedp.Void](`location.pathname === "/shared" && document.querySelector('.gallery-spaces [aria-current="page"]').getAttribute('href') === "/shared" && document.querySelector('.gallery-rail') !== window.oldRail && document.querySelector('.gallery-usage-ring') !== null`, chromedp.WithPollingTimeout(5*time.Second))))
	require.Greater(t, ringRequests.Load(), before, "the swapped-in desktop rail loads the ring again")

	// Resizing back to phone hides it without a fresh request; the markup is
	// already in this desktop document.
	before = ringRequests.Load()
	setViewport(390, 844, true)
	check(`getComputedStyle(document.querySelector('.gallery-rail-usage')).display === 'none'`, "the phone layout hides a ring left by a desktop resize")
	require.Equal(t, before, ringRequests.Load())
}

func TestStorageUsageRingDoesNotCoverCrowdedFiltersBrowser(t *testing.T) {
	r := newTestRouter(t)
	r.cfg.Entitlements = enforcing(1000)
	created := doJSON(t, r, "POST", "/api/artifacts", map[string]any{
		"title": "Ring fixture", "body": "<html>" + strings.Repeat("x", 237) + "</html>", "network_allowlist": []string{},
	})
	require.Equal(t, http.StatusCreated, created.Code)
	for i := 0; i < 24; i++ {
		require.NoError(t, r.cfg.Store.CreateTag(t.Context(), &store.Tag{
			ID: fmt.Sprintf("crowded-tag-%02d", i), OwnerID: defaultOwnerID,
			Name: fmt.Sprintf("Tag %02d", i), Color: "#377a64",
		}))
	}
	app := httptest.NewServer(r)
	defer app.Close()
	r.cfg.AppOrigin = app.URL

	browser, err := chromium.New(chromiumtest.Start(t))
	require.NoError(t, err)
	ctx, cancel, err := browser.Tab(context.Background())
	require.NoError(t, err)
	defer cancel()
	ctx, cancel = context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	_, err = chromedp.Call(ctx, emulation.SetDeviceMetricsOverride, emulation.SetDeviceMetricsOverrideParams{Width: 1280, Height: 800, DeviceScaleFactor: 1})
	require.NoError(t, err)
	require.NoError(t, chromedp.Do(ctx, chromedp.Navigate(app.URL+"/search"), chromedp.WaitVisible(chromedp.CSS(`.gallery-usage-ring`))))
	ok, err := chromedp.Run(ctx, chromedp.Evaluate[bool](`(() => {
  const scroll = document.querySelector('.gallery-rail-scroll');
  const options = scroll.querySelectorAll('.gallery-filter-section a');
  const last = options[options.length - 1];
  scroll.scrollTop = scroll.scrollHeight;
  const scrollRect = scroll.getBoundingClientRect();
  const ringRect = document.querySelector('.gallery-rail-usage').getBoundingClientRect();
  const optionRect = last.getBoundingClientRect();
  const hit = document.elementFromPoint(optionRect.left + optionRect.width / 2, optionRect.top + optionRect.height / 2);
  return scroll.scrollHeight > scroll.clientHeight &&
    ringRect.top >= scrollRect.bottom - 1 &&
    optionRect.bottom <= scrollRect.bottom + 1 &&
    hit?.closest('.gallery-filter-section a') === last;
})()`))
	require.NoError(t, err)
	require.True(t, ok, "a crowded filter list scrolls above the ring, leaving its last control clickable and uncovered")

	// A short desktop window gives the scroll region real height instead of
	// collapsing it to zero, and keeps the ring inside the rail.
	_, err = chromedp.Call(ctx, emulation.SetDeviceMetricsOverride, emulation.SetDeviceMetricsOverrideParams{Width: 1024, Height: 300, DeviceScaleFactor: 1})
	require.NoError(t, err)
	ok, err = chromedp.Run(ctx, chromedp.Evaluate[bool](`(() => {
  const scroll = document.querySelector('.gallery-rail-scroll');
  const rail = document.querySelector('.gallery-rail').getBoundingClientRect();
  const options = scroll.querySelectorAll('.gallery-filter-section a');
  const last = options[options.length - 1];
  scroll.scrollTop = scroll.scrollHeight;
  const scrollRect = scroll.getBoundingClientRect();
  const ringRect = document.querySelector('.gallery-rail-usage').getBoundingClientRect();
  const optionRect = last.getBoundingClientRect();
  const hit = document.elementFromPoint(optionRect.left + optionRect.width / 2, optionRect.top + optionRect.height / 2);
  return scroll.clientHeight >= 44 &&
    scroll.scrollHeight > scroll.clientHeight &&
    ringRect.top >= scrollRect.bottom - 1 &&
    ringRect.bottom <= rail.bottom &&
    ringRect.top >= 0 &&
    optionRect.bottom <= scrollRect.bottom + 1 &&
    hit?.closest('.gallery-filter-section a') === last;
})()`))
	require.NoError(t, err)
	require.True(t, ok, "a short desktop viewport scrolls navigation and filters together above a fully visible ring footer")
}

func TestStorageUsageRingRefreshesAfterDuplicationBrowser(t *testing.T) {
	r := newTestRouter(t)
	r.cfg.Entitlements = enforcing(1000)
	body := "<html>" + strings.Repeat("x", 237) + "</html>"
	original := createArtifact(t, r, map[string]any{
		"title": "Ring fixture", "body": body, "network_allowlist": []string{},
	})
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
	ctx, cancel = context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	setViewport := func(width, height int64, mobile bool) {
		t.Helper()
		_, err := chromedp.Call(ctx, emulation.SetDeviceMetricsOverride, emulation.SetDeviceMetricsOverrideParams{Width: width, Height: height, DeviceScaleFactor: 1, Mobile: mobile})
		require.NoError(t, err)
	}
	duplicate := func(id string) {
		t.Helper()
		require.NoError(t, chromedp.Do(ctx,
			chromedp.Evaluate[chromedp.Void](`(() => {
  document.querySelector('#card-actions-`+id+`-trigger').click();
  document.querySelector('#card-actions-`+id+` [data-action-menu-event-param="jigsmith:duplicate"]').click();
})()`),
			chromedp.Poll[chromedp.Void](`document.querySelector('[data-duplicate-dialog]').open`, chromedp.WithPollingTimeout(5*time.Second)),
			chromedp.Evaluate[chromedp.Void](`document.querySelector('[data-duplicate-dialog] form').requestSubmit()`),
			chromedp.Poll[chromedp.Void](`!document.querySelector('[data-duplicate-dialog]').open`, chromedp.WithPollingTimeout(5*time.Second))))
	}

	// Duplicating adds a full copy of the bytes, so the desktop ring moves from
	// 25% to 50% through the artifact-change event.
	setViewport(1280, 800, false)
	require.NoError(t, chromedp.Do(ctx, chromedp.Navigate(app.URL+"/search"), chromedp.WaitVisible(chromedp.CSS(`.gallery-usage-ring`))))
	ok, err := chromedp.Run(ctx, chromedp.Evaluate[bool](`document.querySelector('.gallery-usage-percent').textContent === '25%' && document.querySelector('.gallery-usage-ring').getAttribute('aria-label').includes('250 B of 1,000 B used (25%)')`))
	require.NoError(t, err)
	require.True(t, ok)
	beforeDesktop := ringRequests.Load()
	duplicate(original)
	require.NoError(t, chromedp.Do(ctx, chromedp.Poll[chromedp.Void](`document.querySelector('.gallery-usage-percent').textContent === '50%' && document.querySelector('.gallery-usage-ring').getAttribute('aria-label').includes('500 B of 1,000 B used (50%)')`, chromedp.WithPollingTimeout(5*time.Second))))
	require.Greater(t, ringRequests.Load(), beforeDesktop, "desktop duplication refreshes the ring")

	// Narrowing the same page to the phone layout hides the ring. A mobile
	// duplication still makes zero requests; widening again refreshes the ring
	// to 75% without a page reload.
	setViewport(390, 844, true)
	require.NoError(t, chromedp.Do(ctx, chromedp.Poll[chromedp.Void](`getComputedStyle(document.querySelector('.gallery-rail-usage')).display === 'none'`, chromedp.WithPollingTimeout(5*time.Second))))
	beforeMobile := ringRequests.Load()
	duplicate(original)
	require.NoError(t, chromedp.Do(ctx, chromedp.Poll[chromedp.Void](`document.querySelectorAll('.card').length === 3`, chromedp.WithPollingTimeout(5*time.Second))))
	require.Equal(t, beforeMobile, ringRequests.Load(), "a phone duplication must not request or receive the ring")

	setViewport(1280, 800, false)
	require.NoError(t, chromedp.Do(ctx, chromedp.Poll[chromedp.Void](`document.querySelector('.gallery-usage-percent').textContent === '75%' && document.querySelector('.gallery-usage-ring').getAttribute('aria-label').includes('750 B of 1,000 B used (75%)')`, chromedp.WithPollingTimeout(5*time.Second))))
	require.Greater(t, ringRequests.Load(), beforeMobile, "widening after a mobile duplication refreshes the ring")
}

func TestStorageUsageRingQueuedRequestDoesNotStartOnMobileBrowser(t *testing.T) {
	r := newTestRouter(t)
	r.cfg.Entitlements = enforcing(1000)
	created := doJSON(t, r, "POST", "/api/artifacts", map[string]any{
		"title": "Ring fixture", "body": "<html>" + strings.Repeat("x", 237) + "</html>", "network_allowlist": []string{},
	})
	require.Equal(t, http.StatusCreated, created.Code)

	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	var ringRequests atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/partials/storage-usage" {
			if ringRequests.Add(1) == 1 {
				entered <- struct{}{}
				<-release
			}
		}
		r.ServeHTTP(w, req)
	}))
	defer app.Close()
	defer unblock()
	r.cfg.AppOrigin = app.URL

	browser, err := chromium.New(chromiumtest.Start(t))
	require.NoError(t, err)
	ctx, cancel, err := browser.Tab(context.Background())
	require.NoError(t, err)
	defer cancel()
	ctx, cancel = context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	_, err = chromedp.Call(ctx, emulation.SetDeviceMetricsOverride, emulation.SetDeviceMetricsOverrideParams{Width: 1280, Height: 800, DeviceScaleFactor: 1})
	require.NoError(t, err)
	require.NoError(t, chromedp.Do(ctx, chromedp.Navigate(app.URL+"/search"), chromedp.WaitVisible(chromedp.CSS(`.gallery-spaces`))))
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the desktop ring request never started")
	}
	// Queue a second request while the first is still held, then leave desktop
	// before the held response finishes.
	require.NoError(t, chromedp.Do(ctx, chromedp.Evaluate[chromedp.Void](`document.querySelector('#gallery-content').dispatchEvent(new CustomEvent('jigsmith:artifacts-changed', {bubbles: true}))`)))
	_, err = chromedp.Call(ctx, emulation.SetDeviceMetricsOverride, emulation.SetDeviceMetricsOverrideParams{Width: 390, Height: 844, DeviceScaleFactor: 1, Mobile: true})
	require.NoError(t, err)
	unblock()
	require.NoError(t, chromedp.Do(ctx, chromedp.Sleep(400*time.Millisecond)))
	require.Equal(t, int32(1), ringRequests.Load(), "a queued desktop request must not start after narrowing to mobile")
}
