package api

import (
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"
	"github.com/stretchr/testify/require"

	"github.com/momja/Jigsmith/internal/store"
)

// Deletes, restores and erases through the pages a person uses. Set
// TRASH_SCREENSHOT_DIR to keep a picture of each step.
func TestTrashBrowser(t *testing.T) {
	t.Parallel()
	for _, width := range []int64{1280, 390} {
		for _, scheme := range []string{"light", "dark"} {
			t.Run(fmt.Sprintf("%d %s", width, scheme), func(t *testing.T) { deleteRestoreAndErase(t, width, scheme) })
		}
	}
}

func deleteRestoreAndErase(t *testing.T, width int64, scheme string) {
	in := newTwoOwnerInstance(t)
	require.NoError(t, in.ro.cfg.Store.UpdateArtifact(t.Context(), in.ownerTwo, in.artifactTwo, map[string]any{"title": "Reading list"}))
	const long = "A workout planner with a much longer title than most <b>artifacts</b> have"
	seedOwnedArtifact(t, in.ro, in.ownerTwo, "second", long, "planner", "state")
	app := httptest.NewServer(in.ro)
	defer app.Close()
	in.ro.cfg.AppOrigin = app.URL

	b := newModalBrowser(t, width)
	_, err := chromedp.Call(b.ctx, network.SetCookie, network.SetCookieParams{Name: in.cookieTwo.Name, Value: in.cookieTwo.Value, URL: app.URL, Path: "/"})
	require.NoError(t, err)
	_, err = chromedp.Call(b.ctx, emulation.SetEmulatedMedia, emulation.SetEmulatedMediaParams{Features: []*emulation.MediaFeature{{Name: "prefers-color-scheme", Value: scheme}}})
	require.NoError(t, err)
	capture := func(step string) {
		t.Helper()
		b.check(`document.documentElement.scrollWidth <= innerWidth`)
		dir := os.Getenv("TRASH_SCREENSHOT_DIR")
		if dir == "" {
			return
		}
		require.NoError(t, os.MkdirAll(dir, 0o755))
		shot, err := chromedp.Run(b.ctx, chromedp.CaptureScreenshot())
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(dir, fmt.Sprintf("%s-%d-%s.png", step, width, scheme)), shot, 0o644))
	}
	settings := func() {
		t.Helper()
		b.run(chromedp.Navigate(app.URL + "/settings"))
		b.wait(`document.readyState === 'complete' && window.htmx && document.querySelector('#trash')`)
		b.eval(`document.querySelector('#storage').scrollIntoView()`)
	}

	settings()
	b.check(`document.querySelector('#trash-body').textContent.trim() === 'The trash is empty.'`)
	capture("1-settings-empty")

	// The edit page asks first, and cancelling changes nothing.
	b.run(chromedp.Navigate(app.URL + "/artifacts/" + in.artifactTwo + "/edit"))
	b.wait(`document.readyState === 'complete' && document.querySelector('[data-delete-artifact]')`)
	openDelete := `document.querySelector('[data-delete-artifact]').click()`
	b.eval(openDelete)
	b.wait(`document.querySelector('#delete-modal').open`)
	b.check(`document.activeElement.id === 'delete-cancel'`)
	b.check(`document.querySelector('#delete-modal').textContent.includes('You can restore it from Settings for 30 days.')`)
	capture("2-delete-dialog")
	b.run(chromedp.KeyEvent(kb.Escape))
	b.wait(`!document.querySelector('#delete-modal').open`)
	b.check(`document.activeElement.matches('[data-delete-artifact]')`)
	b.eval(openDelete)
	b.eval(`document.querySelector('#delete-confirm').click()`)

	// The gallery says where it went, once.
	require.Eventually(t, func() bool { // the page navigates, which ends a browser-side wait
		shown, err := chromedp.Run(b.ctx, chromedp.Evaluate[bool](`location.pathname === '/' && document.querySelector('[data-trash-notice]')?.hidden === false`))
		return err == nil && shown
	}, 8*time.Second, 50*time.Millisecond)
	b.check(`document.querySelector('[data-trash-notice]').textContent === '“Reading list” is in the trash in Settings. You can restore it from there.'`)
	b.check(`new URL(document.querySelector('[data-trash-notice] a').href).pathname === '/settings'`)
	if os.Getenv("TRASH_SCREENSHOT_DIR") != "" {
		time.Sleep(time.Second) // let the cross-fade between the pages end
	}
	capture("3-gallery-notice")
	b.run(chromedp.Reload())
	b.wait(`document.readyState === 'complete' && document.querySelector('[data-trash-notice]')`)
	b.check(`document.querySelector('[data-trash-notice]').hidden`)

	require.Equal(t, 204, in.send(t, "DELETE", "/api/artifacts/second", "", in.cookieTwo).Code)
	settings()
	b.check(`document.querySelectorAll('.trash-list li').length === 2`)
	capture("4-settings-items")

	// Restoring takes it off the list and leaves focus in the section.
	b.eval(`{ const button = document.querySelector('[data-trash-restore="` + in.artifactTwo + `"]'); button.focus(); button.click(); }`)
	b.wait(`document.querySelectorAll('.trash-list li').length === 1`)
	b.wait(`document.activeElement.id === 'trash-heading'`)
	b.check(`document.querySelector('#trash-status').textContent === '“Reading list” is back in your gallery.'`)
	capture("5-settings-restored")
	a, err := in.ro.cfg.Store.GetArtifactReadableBy(t.Context(), store.ViewerID(in.ownerTwo), in.artifactTwo)
	require.NoError(t, err)
	require.NotNil(t, a)

	// Erasing asks first, and the storage figure follows.
	b.eval(`window.usedBefore = document.querySelector('#storage-facts').textContent`)
	erase := `document.querySelector('[data-trash-delete="second"]').click()`
	b.eval(erase)
	b.wait(`document.querySelector('#trash-delete-modal').open`)
	b.check(`document.querySelector('#trash-delete-body').textContent.startsWith('“` + long + `” will be erased')`)
	capture("6-settings-confirm")
	b.eval(`document.querySelector('#trash-delete-modal [data-modal-dismiss]').click()`)
	b.wait(`!document.querySelector('#trash-delete-modal').open`)
	b.check(`document.querySelectorAll('.trash-list li').length === 1`)
	b.eval(erase)
	b.eval(`document.querySelector('#trash-delete-confirm').click()`)
	b.wait(`document.querySelector('#trash-body').textContent.trim() === 'The trash is empty.'`)
	b.check(`!document.querySelector('#trash-delete-modal').open`)
	b.wait(`document.querySelector('#storage-facts').textContent !== usedBefore`)
	capture("7-settings-erased")
}
