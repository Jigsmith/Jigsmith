package api

import (
	"archive/zip"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/browser"
	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/require"
)

// Clicking the link in Settings saves a file, and a page taken from it runs
// from disk with its assets and with no server to ask.
func TestLibraryDownloadFromSettingsBrowser(t *testing.T) {
	in := newProfileInstance(t, "download-browser", "download@example.test")
	ctx := t.Context()
	const pixel = `<svg xmlns="http://www.w3.org/2000/svg" width="7" height="5"/>`
	id, blobID := "browser-artifact", store.AssetBlobID(in.user.ID, []byte(pixel))
	require.NoError(t, in.ro.cfg.Blob.Put(ctx, blobID, strings.NewReader(pixel)))
	require.NoError(t, in.ro.cfg.Blob.Put(ctx, "browser-source", strings.NewReader(
		`<!doctype html><html><head><title>Trip</title></head><body><img src="https://render.test/a/`+id+`/assets/pixel"><p id="out"></p>`+
			`<script>localStorage.setItem('k','v');document.getElementById('out').textContent='ran '+localStorage.getItem('k')</script></body></html>`)))
	require.NoError(t, in.st.PutArtifact(ctx, &store.Artifact{ID: id, OwnerID: in.user.ID, Title: "Trip planner", SourceBlobID: "browser-source", Tier: store.Tier1}))
	_, err := in.st.ReplaceArtifactAssets(ctx, in.user.ID, id, "g", []store.ArtifactAsset{
		{ID: "pixel", BlobID: blobID, SourceURL: "https://example.test/pixel.svg", ContentType: "image/svg+xml", SizeBytes: int64(len(pixel))}})
	require.NoError(t, err)

	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.AddCookie(in.cookie)
		in.ro.ServeHTTP(w, r)
	}))
	in.ro.cfg.AppOrigin = app.URL
	downloads := t.TempDir()

	for _, width := range []int64{1280, 390} {
		b := newModalBrowser(t, width)
		for _, scheme := range []string{"light", "dark"} {
			_, err := chromedp.Call(b.ctx, emulation.SetEmulatedMedia, emulation.SetEmulatedMediaParams{
				Features: []*emulation.MediaFeature{{Name: "prefers-color-scheme", Value: scheme}}})
			require.NoError(t, err)
			b.run(chromedp.Navigate(app.URL + "/settings"))
			b.wait(`document.getElementById('library-export')`)
			b.check(`document.documentElement.scrollWidth <= innerWidth`)
			b.captureElement("#download", fmt.Sprintf("download-%d-%s", width, scheme))
			b.captureElement(".card-danger", fmt.Sprintf("delete-account-%d-%s", width, scheme))
		}
		b.eval(`document.querySelector('.card-danger a[href="#download"]').click()`)
		b.wait(`(r => r.top >= 0 && r.top < innerHeight)(document.getElementById('download').getBoundingClientRect())`)

		_, err := chromedp.Call(b.ctx, browser.SetDownloadBehavior, browser.SetDownloadBehaviorParams{
			Behavior: browser.SetDownloadBehaviorBehaviorAllow, DownloadPath: downloads,
			BrowserContextID: chromedp.FromContext(b.ctx).BrowserContextID})
		require.NoError(t, err)
		b.eval(`document.getElementById('library-export').click()`)
		var saved []string
		require.Eventually(t, func() bool {
			saved, _ = filepath.Glob(filepath.Join(downloads, "jigsmith-gallery-*.zip"))
			return len(saved) == 1
		}, 10*time.Second, 50*time.Millisecond)
		b.check(`location.pathname === '/settings'`)

		folder := t.TempDir()
		unpack(t, saved[0], folder)
		require.NoError(t, os.Remove(saved[0]))
		pages, err := filepath.Glob(filepath.Join(folder, "Trip-planner-*", "index.html"))
		require.NoError(t, err)
		require.Len(t, pages, 1)
		b.run(chromedp.Navigate("file://" + pages[0]))
		b.wait(`document.getElementById('out').textContent === 'ran v'`)
		b.check(`document.images[0].complete && document.images[0].naturalWidth === 7`)
	}
	app.Close()
}

// captureElement saves one element for review when JIGSMITH_REVIEW_DIR is set.
func (b modalBrowser) captureElement(selector, name string) {
	b.t.Helper()
	dir := os.Getenv("JIGSMITH_REVIEW_DIR")
	if dir == "" {
		return
	}
	require.NoError(b.t, os.MkdirAll(dir, 0755))
	b.run(chromedp.Evaluate[chromedp.Void](`document.fonts.ready`, chromedp.EvalAwaitPromise))
	shot, err := chromedp.Run(b.ctx, chromedp.Screenshot(chromedp.CSS(selector)))
	require.NoError(b.t, err)
	require.NoError(b.t, os.WriteFile(filepath.Join(dir, name+".png"), shot, 0644))
}

func unpack(t *testing.T, archivePath, dst string) {
	t.Helper()
	archive, err := zip.OpenReader(archivePath)
	require.NoError(t, err)
	defer archive.Close()
	for _, file := range archive.File {
		rc, err := file.Open()
		require.NoError(t, err)
		body, err := io.ReadAll(rc)
		require.NoError(t, err)
		target := filepath.Join(dst, filepath.FromSlash(file.Name))
		require.NoError(t, os.MkdirAll(filepath.Dir(target), 0755))
		require.NoError(t, os.WriteFile(target, body, 0644))
	}
}
