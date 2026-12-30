package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"
	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/chromium"
	"github.com/momja/Jigsmith/internal/chromium/chromiumtest"
	"github.com/momja/Jigsmith/internal/messages"
	"github.com/momja/Jigsmith/internal/portableui"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/require"
)

func TestAgentThemeChoiceBrowser(t *testing.T) {
	t.Parallel()
	h := newPiHarness(t)
	app := httptest.NewServer(h.router)
	renderMux := http.NewServeMux()
	render := httptest.NewServer(renderMux)
	h.router.cfg.AppOrigin = app.URL
	h.router.cfg.RenderOrigin = render.URL
	renderMux.Handle("/", h.router.RenderHandler(testRenderStore(h.router)))
	browser, err := chromium.New(chromiumtest.Start(t))
	require.NoError(t, err)
	ctx, closeTab, err := browser.Tab(context.Background())
	require.NoError(t, err)
	ctx, timeout := context.WithTimeout(ctx, 120*time.Second)
	defer func() { timeout(); closeTab(); render.Close(); app.CloseClientConnections(); app.Close() }()
	run := func(actions ...chromedp.Action[chromedp.Void]) {
		t.Helper()
		require.NoError(t, chromedp.Do(ctx, actions...))
	}
	check := func(js string) {
		t.Helper()
		ok, err := chromedp.Run(ctx, chromedp.Evaluate[bool](js))
		require.NoError(t, err)
		require.True(t, ok, js)
	}
	for _, width := range []int64{1280, 390, 320} {
		theme := "light"
		if width == 390 {
			theme = "dark"
		}
		_, err = chromedp.Call(ctx, emulation.SetEmulatedMedia, emulation.SetEmulatedMediaParams{Features: []*emulation.MediaFeature{{Name: "prefers-color-scheme", Value: theme}}})
		require.NoError(t, err)
		require.NoError(t, h.router.cfg.Store.SetLibraryLook(context.Background(), store.OwnerID(defaultOwnerID), store.LookGrove))
		body := `<html class="jigsmith-ui-v1"><body><main>Theme demo</main></body></html>`
		current := agent.ThemeLibrary
		session, artifact, _, events, unsubscribe := askMockThemeWithBody(t, h, body)
		if width == 390 {
			current = store.LookIris
			setArtifactLook(t, h, artifact, current)
		}
		run(chromedp.EmulateViewport(width, 900), chromedp.Navigate(app.URL+"/artifacts/"+artifact+"?modify=1&live="+session),
			chromedp.Poll[chromedp.Void](`!!document.querySelector('[data-controller="agent-theme"]')`))
		check(fmt.Sprintf(`document.querySelectorAll('[data-controller="agent-theme"] input[name="theme"]').length === %d`, len(themeChoices(messages.EnglishUS))+1))
		check(fmt.Sprintf(`document.querySelector('[data-controller="agent-theme"] input[value="%s"]').checked`, current))
		check(`document.querySelectorAll('[data-controller="agent-theme"] .theme-preview').length === document.querySelectorAll('[data-controller="agent-theme"] input[name="theme"]').length`)
		check(`document.documentElement.scrollWidth <= innerWidth`)
		// The layout of the artifact's settings: Gallery and every theme fill an
		// even grid of equal tiles without scrolling.
		check(`(() => {
			const strip = document.querySelector('[data-controller="agent-theme"] .artifact-theme-strip');
			const tiles = [...strip.querySelectorAll('.appearance-choice')].map(tile => tile.getBoundingClientRect());
			const columns = innerWidth > 859 ? 4 : 2;
			const rows = new Set(tiles.map(tile => Math.round(tile.top)));
			return tiles.length % columns === 0 && rows.size === tiles.length / columns
				&& tiles.every(tile => Math.abs(tile.width - tiles[0].width) < 1 && Math.abs(tile.height - tiles[0].height) < 1)
				&& strip.scrollWidth <= strip.clientWidth;
		})()`)
		// Enlarged text must not push one tile's radio over its neighbor.
		check(`(() => {
			const root = document.documentElement;
			root.style.fontSize = '20px';
			const boxes = [...document.querySelectorAll('[data-controller="agent-theme"] input[name="theme"]')].map(input => input.getBoundingClientRect());
			root.style.fontSize = '';
			return boxes.every((a, i) => boxes.slice(i + 1).every(b =>
				a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1));
		})()`)
		if width == 390 {
			check(`document.documentElement.dataset.galleryTheme === 'iris'`)
		}
		if dir := os.Getenv("JIGSMITH_REVIEW_DIR"); dir != "" {
			require.NoError(t, os.MkdirAll(dir, 0755))
			run(chromedp.Evaluate[chromedp.Void](`document.querySelector('[data-interaction-id]').scrollIntoView({block:'start'})`))
			shot, err := chromedp.Run(ctx, chromedp.CaptureScreenshot())
			require.NoError(t, err)
			require.NoError(t, os.WriteFile(filepath.Join(dir, fmt.Sprintf("theme-card-%d.png", width)), shot, 0644))
		}
		switch width {
		case 1280:
			run(chromedp.Evaluate[chromedp.Void](`window.__frameBefore = document.querySelector('#live-artifact-frame').contentWindow`))
			run(chromedp.Poll[chromedp.Void](`document.activeElement?.id.startsWith('agent-interaction-')`))
			run(chromedp.Evaluate[chromedp.Void](`document.querySelector('[data-controller="agent-theme"] input[value="grove"]').focus()`))
			check(`document.activeElement.matches('[data-controller="agent-theme"] input[value="grove"]')`)
			run(chromedp.KeyEvent(kb.ArrowRight))
			check(`document.querySelector('[data-controller="agent-theme"] input[value="tide"]').checked`)
			run(chromedp.KeyEvent(kb.Tab))
			check(`document.activeElement.matches('[data-controller="agent-theme"] button[type="submit"]')`)
			run(chromedp.KeyEvent(kb.Enter))
			run(chromedp.Poll[chromedp.Void](`document.querySelector('[data-interaction-id]')?.dataset.pending === 'false' && document.querySelector('.question-completed')?.textContent.includes('Theme set to Tide.')`))
			run(chromedp.Poll[chromedp.Void](`document.documentElement.dataset.galleryTheme === 'tide'`))
			check(`document.querySelector('#live-artifact-frame').contentWindow !== window.__frameBefore`)
			tide := portableui.Chrome(store.LookTide)
			check(fmt.Sprintf(`document.querySelector('meta[name="theme-color"][media*="light"]').content === %q && document.querySelector('meta[name="theme-color"][media*="dark"]').content === %q`, tide.Light, tide.Dark))
			check(`document.activeElement && document.activeElement.id.startsWith('agent-interaction-')`)
			require.Equal(t, store.LookTide, artifactLook(t, h, artifact))
			settles(t, events, 1)

			// Remount after the card is replaced: a second prompt opens a new
			// controller instance, and the persisted choice is selected.
			prompt := doJSON(t, h.router, http.MethodPost, "/api/agent/sessions/"+session+"/prompt", map[string]string{"message": "mock-choose-theme"})
			require.Equal(t, http.StatusAccepted, prompt.Code, prompt.Body.String())
			seen := awaitEvent(t, events, func(line string) bool {
				return strings.Contains(line, `"jigsmith_interaction"`) && strings.Contains(line, `"pending":true`)
			}, "the second theme card")
			var request struct {
				RequestID string `json:"requestId"`
			}
			require.NoError(t, json.Unmarshal([]byte(seen[len(seen)-1]), &request))
			run(chromedp.Poll[chromedp.Void](fmt.Sprintf(`(document.getElementById(%q)?.querySelector('input[value="tide"]')?.checked) === true`, "agent-interaction-"+request.RequestID)))
			run(chromedp.Click(chromedp.CSS(`[data-action="agent-theme#cancel"]`)),
				chromedp.Poll[chromedp.Void](`document.querySelector('[data-interaction-id]')?.dataset.pending === 'false' && document.querySelector('.question-skipped')?.textContent.includes('Theme not changed.')`))
			require.Equal(t, store.LookTide, artifactLook(t, h, artifact))
			settles(t, events, 1)
		case 390:
			// Back to the library: the artifact drops its own theme for Grove.
			run(chromedp.Evaluate[chromedp.Void](`window.__frameBefore = document.querySelector('#live-artifact-frame').contentWindow`))
			run(chromedp.Click(chromedp.CSS(`[data-controller="agent-theme"] input[value="library"]`)),
				chromedp.Click(chromedp.CSS(`[data-controller="agent-theme"] [type="submit"]`)),
				chromedp.Poll[chromedp.Void](`document.querySelector('[data-interaction-id]')?.dataset.pending === 'false' && document.querySelector('.question-completed')?.textContent.includes('Theme set to follow your gallery.') && document.documentElement.dataset.galleryTheme === 'grove'`))
			check(`document.querySelector('#live-artifact-frame').contentWindow !== window.__frameBefore`)
			require.Empty(t, artifactLook(t, h, artifact))
			settles(t, events, 1)
		default:
			run(chromedp.Click(chromedp.CSS(`[data-action="agent-theme#cancel"]`)),
				chromedp.Poll[chromedp.Void](`document.querySelector('[data-interaction-id]')?.dataset.pending === 'false' && document.querySelector('.question-skipped')?.textContent.includes('Theme not changed.') && document.documentElement.dataset.galleryTheme === 'grove'`))
			require.Empty(t, artifactLook(t, h, artifact))
			settles(t, events, 1)
		}
		check(`document.documentElement.scrollWidth <= innerWidth`)
		check(`!document.querySelector('[data-controller="agent-theme"] input[name="theme"]')`)
		unsubscribe()
	}
}
