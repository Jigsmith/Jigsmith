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
	"sync/atomic"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"
	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/chromium"
	"github.com/momja/Jigsmith/internal/chromium/chromiumtest"
	"github.com/stretchr/testify/require"
)

func TestNewPageChooserBrowser(t *testing.T) {
	t.Parallel()
	r := newTestRouter(t)
	// An agent-capable instance: these tests drive the brief, and Build is the
	// control a server without an agent deliberately turns off (Exh-xj41).
	r.cfg.Agent = &agent.Manager{}
	app := httptest.NewServer(r)
	defer app.Close()
	r.cfg.AppOrigin = app.URL
	browser, err := chromium.New(chromiumtest.Start(t))
	require.NoError(t, err)
	ctx, cancel, err := browser.Tab(context.Background())
	require.NoError(t, err)
	defer cancel()
	ctx, timeout := context.WithTimeout(ctx, 90*time.Second)
	defer timeout()

	for _, width := range []int64{320, 375, 390, 430, 1280} {
		for _, scheme := range []string{"light", "dark"} {
			t.Run(fmt.Sprintf("%d/%s", width, scheme), func(t *testing.T) {
				_, err := chromedp.Call(ctx, emulation.SetDeviceMetricsOverride, emulation.SetDeviceMetricsOverrideParams{Width: width, Height: 844, DeviceScaleFactor: 1})
				require.NoError(t, err)
				_, err = chromedp.Call(ctx, emulation.SetEmulatedMedia, emulation.SetEmulatedMediaParams{Features: []*emulation.MediaFeature{{Name: "prefers-color-scheme", Value: scheme}}})
				require.NoError(t, err)
				require.NoError(t, chromedp.Do(ctx, chromedp.Navigate(app.URL+"/new")))
				for _, mode := range []string{"agent", "paste", "url"} {
					if mode != "agent" {
						require.NoError(t, chromedp.Do(ctx, chromedp.Click(chromedp.CSS(`.route[data-mode="`+mode+`"]`))))
					}
					fits, err := chromedp.Run(ctx, chromedp.Evaluate[bool](`(() => {
						const routes = [...document.querySelectorAll('.route')];
						const selected = document.querySelector('.route[aria-pressed="true"]');
						if (document.querySelectorAll('.route[aria-pressed="true"]').length !== 1) return false;
						if (document.documentElement.scrollWidth > innerWidth) return false;
						const hit = el => { const r = el.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; };
						if (selected.dataset.mode === 'agent') {
							const box = document.querySelector('#agent-panel .prompt-box');
							const title = box.querySelector('#agent-title');
							const prompt = box.querySelector('#agent-description');
							const starters = document.querySelector('.starter-picker');
							return !selected.getClientRects().length && routes.slice(1).every(hit) &&
								[...box.querySelectorAll('button,input,textarea')].every(hit) &&
								title.getBoundingClientRect().bottom <= prompt.getBoundingClientRect().top &&
								title.labels[0].innerText.trim() === 'Optional' && !title.required &&
								box.getBoundingClientRect().bottom < starters.getBoundingClientRect().top &&
								starters.getBoundingClientRect().bottom < document.querySelector('.routes').getBoundingClientRect().top &&
								document.querySelector('.routes').getBoundingClientRect().bottom < innerHeight;
						}
						if (!routes.every(hit)) return false;
						const note = document.querySelector('#route-description');
						if (innerWidth > 640) return !note.getClientRects().length && routes.every(el => el.querySelector('.route-note').getClientRects().length);
						const panel = document.querySelector('.ingest-panel:not([hidden])');
						const action = panel.querySelector('.ingest-foot button').getBoundingClientRect();
						return routes.every(el => !el.querySelector('.route-note').getClientRects().length) &&
							note.textContent === selected.querySelector('.route-note').textContent &&
							note.getBoundingClientRect().top >= document.querySelector('.routes').getBoundingClientRect().bottom &&
							panel.getBoundingClientRect().top >= note.getBoundingClientRect().bottom &&
							panel.getBoundingClientRect().top - note.getBoundingClientRect().bottom <= 24 && action.bottom < innerHeight &&
							[...panel.querySelectorAll('.field,.btn,.snapshot-row')].filter(el => el.getClientRects().length).every(el => el.getBoundingClientRect().height >= 44);
					})()`))
					require.NoError(t, err)
					require.True(t, fits, "%s: compact choices, one explanation and reachable action", mode)
					if dir := os.Getenv("NEW_PAGE_SCREENSHOT_DIR"); dir != "" {
						require.NoError(t, os.MkdirAll(dir, 0755))
						shot, err := chromedp.Run(ctx, chromedp.Screenshot(chromedp.CSS(`body`)))
						require.NoError(t, err)
						require.NoError(t, os.WriteFile(filepath.Join(dir, fmt.Sprintf("%d-%s-%s.png", width, scheme, mode)), shot, 0644))
					}
				}
				if width > 640 {
					return
				}
				// Stress the actual page with long labels and twice its computed text
				// sizes, without shrinking touch targets or clipping the page to hide overflow.
				require.NoError(t, chromedp.Do(ctx, chromedp.Evaluate[chromedp.Void](`
					document.querySelector('[data-mode="agent"] .route-label-compact').textContent = 'Build with an assistant';
					document.querySelector('[data-mode="paste"] .route-label-compact').textContent = 'Paste saved HTML source';
					document.querySelector('[data-mode="url"] .route-label-compact').textContent = 'Import from a website address';
					const sizes = [...document.querySelectorAll('main, main *')].map(el => [el, parseFloat(getComputedStyle(el).fontSize)]);
					for (const [el, size] of sizes) el.style.fontSize = size * 2 + 'px';
				`)))
				inset := int64(34)
				_, err = chromedp.Call(ctx, emulation.SetSafeAreaInsetsOverride, emulation.SetSafeAreaInsetsOverrideParams{Insets: &emulation.SafeAreaInsets{Bottom: &inset}})
				require.NoError(t, err)
				for _, mode := range []string{"agent", "paste", "url"} {
					require.NoError(t, chromedp.Do(ctx,
						chromedp.Click(chromedp.CSS(`.route[data-mode="`+mode+`"]`)),
						chromedp.Evaluate[chromedp.Void](`document.querySelector('#agent-panel:not([hidden]) button[type=submit],.ingest-panel:not([hidden]) .ingest-foot button').scrollIntoView({block:'center'})`)))
					fits, err := chromedp.Run(ctx, chromedp.Evaluate[bool](`(() => {
						const action = document.querySelector('#agent-panel:not([hidden]) button[type=submit],.ingest-panel:not([hidden]) .ingest-foot button').getBoundingClientRect();
						return document.documentElement.scrollWidth <= innerWidth && action.top >= 0 && action.bottom <= innerHeight - 34 &&
							[...document.querySelectorAll('.route')].every(el => el.scrollWidth <= el.clientWidth);
					})()`))
					require.NoError(t, err)
					require.True(t, fits, "%s: enlarged text wraps and the action scrolls above the safe area", mode)
				}
				zero := int64(0)
				_, err = chromedp.Call(ctx, emulation.SetSafeAreaInsetsOverride, emulation.SetSafeAreaInsetsOverrideParams{Insets: &emulation.SafeAreaInsets{Bottom: &zero}})
				require.NoError(t, err)
			})
		}
	}
}

func TestNewPageKeepsDraftPrivateWithoutPromptScript(t *testing.T) {
	t.Parallel()
	r := newTestRouter(t)
	r.cfg.Agent = &agent.Manager{}
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasSuffix(req.URL.Path, "/prompt-box.js") {
			http.NotFound(w, req)
			return
		}
		r.ServeHTTP(w, req)
	}))
	defer app.Close()
	r.cfg.AppOrigin = app.URL
	b := newModalBrowser(t, 390)
	b.run(chromedp.Navigate(app.URL+"/new"),
		chromedp.SendKeys(chromedp.CSS("#agent-description"), "Personal plans"),
		chromedp.SendKeys(chromedp.CSS("#agent-title"), "Daybook"))
	b.check(`document.querySelector('#agent-panel button[type=submit]').disabled &&
		!Array.from(new FormData(document.querySelector('#agent-panel'))).length`)
	b.run(promptEnter())
	b.check(`!location.search && document.querySelector('#agent-description').value === 'Personal plans' &&
		document.querySelector('#agent-title').value === 'Daybook'`)
	// A failed AI dependency must not strand the import paths.
	b.run(chromedp.Click(chromedp.CSS("[data-mode=paste]")))
	b.check(`!document.querySelector('#source-field').hidden && document.querySelector('#agent-panel').hidden`)
	b.run(chromedp.Click(chromedp.CSS("[data-mode=url]")))
	b.check(`!document.querySelector('#url-field').hidden`)
	b.run(chromedp.Click(chromedp.CSS("[data-mode=agent]")))
	b.check(`document.querySelector('#agent-description').value === 'Personal plans' &&
		document.querySelector('#agent-panel button[type=submit]').disabled`)
}

func TestNewPageModeSwitchBrowser(t *testing.T) {
	t.Parallel()
	for _, width := range []int64{390, 1280} {
		t.Run(fmt.Sprint(width), func(t *testing.T) {
			r := newTestRouter(t)
			// Build has to be live for this test: it drives the brief's create and
			// hand-off, which a server with no agent turns off (Exh-xj41).
			r.cfg.Agent = &agent.Manager{}
			payloads := make(chan map[string]any, 4)
			var buildCreates int32
			app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.Method == http.MethodPost && req.URL.Path == "/api/artifacts" {
					var payload map[string]any
					if err := json.NewDecoder(req.Body).Decode(&payload); err != nil {
						http.Error(w, err.Error(), http.StatusBadRequest)
						return
					}
					payloads <- payload
					body, _ := payload["body"].(string)
					if strings.Contains(body, "Not built yet") {
						// An agent build: refuse the first attempt, then create,
						// so the test can show a definite refusal spending
						// nothing and a second press creating exactly one item.
						if atomic.AddInt32(&buildCreates, 1) == 1 {
							http.Error(w, "Test build refusal", http.StatusBadRequest)
							return
						}
						w.Header().Set("Content-Type", "application/json")
						fmt.Fprint(w, `{"artifact":{"id":"new-build"}}`)
						return
					}
					// Keep the form mounted to verify values survive a server refusal.
					http.Error(w, "Test ingest refusal", http.StatusBadRequest)
					return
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
			ctx, timeout := context.WithTimeout(ctx, 30*time.Second)
			defer timeout()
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
			run(chromedp.EmulateViewport(width, 844), chromedp.Navigate(app.URL+"/new"))
			check(`!document.querySelector('#agent-panel').hidden && !document.querySelector('.cm-editor') && document.querySelector('[data-mode="agent"]').getAttribute('aria-pressed') === 'true'`)
			run(chromedp.Click(chromedp.CSS(`#agent-panel button[type="submit"]`)))
			check(`location.pathname === '/new' && document.activeElement.id === 'agent-description' && !sessionStorage.getItem('exhibit:modify-build-brief') && document.querySelector('#agent-description').value === ''`)
			check(`document.activeElement.getAttribute('aria-invalid') === 'true' &&
				document.activeElement.getAttribute('aria-describedby').split(' ').includes('agent-description-error') &&
				!document.querySelector('#agent-description-error').hidden &&
				document.querySelector('#agent-description-error').textContent === 'Describe what the artifact should do.' &&
				document.querySelector('#agent-status').textContent === ''`)
			run(chromedp.SendKeys(chromedp.CSS(`#agent-title`), "Session timer"), chromedp.SendKeys(chromedp.CSS(`#agent-description`), "Keep my session time"),
				chromedp.Focus(chromedp.CSS(`[data-starter="expenses"]`)), chromedp.KeyEvent(kb.Tab))
			check(`document.activeElement.dataset.mode === 'paste' && document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).outlineStyle === 'solid'`)
			run(chromedp.KeyEvent(kb.Enter), chromedp.WaitVisible(chromedp.CSS(`.cm-editor`)))
			check(`document.activeElement.dataset.mode === 'paste' && document.querySelector('#snapshot-row').hidden && document.querySelector('#url-field').hidden`)
			run(chromedp.Click(chromedp.CSS(`#ingest-panel .ingest-foot button`)))
			check(`document.querySelector('#body-error').textContent === 'Paste the HTML.' && !document.querySelector('#body-error').hidden && document.activeElement.getAttribute('aria-label') === 'HTML source'`)
			run(chromedp.SendKeys(chromedp.CSS(`#title`), "Saved source"), chromedp.SendKeys(chromedp.CSS(`.cm-content`), "Preserved source"),
				chromedp.Evaluate[chromedp.Void](`window.originalEditor = document.querySelector('.cm-editor')`),
				chromedp.Focus(chromedp.CSS(`[data-mode="paste"]`)), chromedp.KeyEvent(kb.Tab), chromedp.KeyEvent(" "))
			check(`document.activeElement.dataset.mode === 'url' && !document.querySelector('#snapshot-row').hidden && document.querySelector('#source-field').hidden`)
			run(chromedp.Click(chromedp.CSS(`#ingest-panel .ingest-foot button`)))
			check(`document.querySelector('#url-input-error').textContent === 'Enter a URL.' && !document.querySelector('#url-input-error').hidden && document.activeElement.id === 'url-input'`)
			run(chromedp.SendKeys(chromedp.CSS(`#url-input`), "https://example.test/tool.html"), chromedp.Click(chromedp.CSS(`#snapshot-toggle`)),
				chromedp.Click(chromedp.CSS(`[data-mode="agent"]`)))
			check(`document.querySelector('#agent-title').value === 'Session timer' && document.querySelector('#agent-description').value === 'Keep my session time'`)
			run(chromedp.Click(chromedp.CSS(`[data-mode="paste"]`)))
			check(`document.querySelector('.cm-editor') === originalEditor && document.querySelectorAll('.cm-editor').length === 1 && document.querySelector('#body').value === 'Preserved source' && document.querySelector('#title').value === 'Saved source'`)
			run(chromedp.Click(chromedp.CSS(`#ingest-panel .ingest-foot button`)), chromedp.Poll[chromedp.Void](`document.querySelector('#status').textContent === 'Couldn’t add the artifact: Test ingest refusal'`))
			select {
			case payload := <-payloads:
				require.Equal(t, "Preserved source", payload["body"])
				require.Equal(t, []any{}, payload["network_allowlist"])
				require.NotContains(t, payload, "snapshot")
				require.NotContains(t, payload, "url")
			case <-ctx.Done():
				t.Fatal("paste did not submit")
			}
			run(chromedp.Click(chromedp.CSS(`[data-mode="url"]`)))
			check(`document.querySelector('#url-input').value === 'https://example.test/tool.html' && !document.querySelector('#snapshot-toggle').checked`)
			run(chromedp.Click(chromedp.CSS(`#ingest-panel .ingest-foot button`)), chromedp.Poll[chromedp.Void](`document.querySelector('#status').textContent === 'Couldn’t add the artifact: Test ingest refusal'`))
			select {
			case payload := <-payloads:
				require.Equal(t, "https://example.test/tool.html", payload["url"])
				require.Equal(t, false, payload["snapshot"])
				require.NotContains(t, payload, "body")
			case <-ctx.Done():
				t.Fatal("URL did not submit")
			}
			run(chromedp.Click(chromedp.CSS(`[data-mode="agent"]`)))
			// Build with an agent creates the artifact here and hands its brief to
			// the artifact page in Modify. A definite refusal spends nothing, so
			// the brief and the form stay exactly as they were.
			run(chromedp.Click(chromedp.CSS(`#agent-panel button[type="submit"]`)),
				chromedp.Poll[chromedp.Void](`document.querySelector('#agent-status').textContent === 'Couldn’t create the artifact: Test build refusal'`))
			check(`location.pathname === '/new' && !document.querySelector('#agent-panel button[type="submit"]').disabled && document.querySelector('#agent-description').value === 'Keep my session time' && !sessionStorage.getItem('exhibit:modify-build-brief')`)
			select {
			case payload := <-payloads:
				require.Equal(t, "Session timer", payload["title"])
				require.Contains(t, payload["body"], "Not built yet.")
				require.NotContains(t, payload["body"], "Keep my session time", "the brief never enters the artifact")
			case <-ctx.Done():
				t.Fatal("the build did not create an artifact")
			}

			// Two presses while the first is in flight are one create, and the
			// brief travels in storage rather than in the URL.
			run(chromedp.Evaluate[chromedp.Void](`(() => {
				const build = document.querySelector('#agent-panel button[type="submit"]');
				build.click();
				build.click();
			})()`))
			// The create navigates; the poll starts a new evaluation on the page
			// that replaced this one.
			// The presses navigate; let that document replace this one before
			// reading where the build went.
			require.NoError(t, chromedp.Do(ctx, chromedp.Sleep(300*time.Millisecond)))
			run(chromedp.Poll[chromedp.Void](`location.pathname === '/artifacts/new-build'`))
			check(`location.search === '?modify=1&build=1' && !location.href.includes('Keep') && !location.href.includes('session')`)
			// The title is already on the created artifact. Only the prompt
			// and its target need to cross the navigation in this tab.
			check(`(() => {
				const brief = JSON.parse(sessionStorage.getItem('exhibit:modify-build-brief'));
				return brief.artifactId === 'new-build' && brief.description === 'Keep my session time' && !('title' in brief);
			})()`)
			select {
			case payload := <-payloads:
				require.Equal(t, "Session timer", payload["title"])
			case <-ctx.Done():
				t.Fatal("the build did not create an artifact")
			}
			select {
			case extra := <-payloads:
				t.Fatalf("the build created a second artifact: %v", extra)
			case <-time.After(300 * time.Millisecond):
			}
		})
	}
}

func TestArtifactStartersBrowser(t *testing.T) {
	t.Parallel()
	ro := newTestRouter(t)
	ro.cfg.Agent = &agent.Manager{}
	app := httptest.NewServer(ro)
	defer app.Close()
	ro.cfg.AppOrigin = app.URL
	for _, width := range []int64{320, 390, 1280} {
		t.Run(fmt.Sprint(width), func(t *testing.T) {
			b := newModalBrowser(t, width)
			if width == 390 {
				_, err := chromedp.Call(b.ctx, emulation.SetEmulatedMedia, emulation.SetEmulatedMediaParams{Features: []*emulation.MediaFeature{{Name: "prefers-color-scheme", Value: "dark"}}})
				require.NoError(t, err)
			}
			if width == 320 {
				_, err := chromedp.Call(b.ctx, emulation.SetEmulatedMedia, emulation.SetEmulatedMediaParams{Features: []*emulation.MediaFeature{{Name: "prefers-reduced-motion", Value: "reduce"}}})
				require.NoError(t, err)
			}
			b.run(chromedp.Navigate(app.URL+"/"), chromedp.WaitVisible(chromedp.CSS(".gallery-welcome .starter")), chromedp.Evaluate[chromedp.Void]("document.fonts.ready", chromedp.EvalAwaitPromise))
			if width == 320 {
				b.check(`document.querySelector('.starter-face') && getComputedStyle(document.querySelector('.starter-face')).animationName === 'none'`)
			}
			b.wait(`document.querySelector('.welcome-deck').getAnimations({subtree:true}).length === 0`)
			// The fanned cards overlap at their edges. Every illustration and
			// title must still be an unambiguous target for its own button.
			const canPickCards = `(() => {
				const buttons = [...document.querySelectorAll('.gallery-welcome button[name=template]')];
				return document.documentElement.scrollWidth <= innerWidth && buttons.length === 3 &&
					buttons.every(button => ['.starter-art', '.starter-title'].every(selector => {
						const r = button.querySelector(selector).getBoundingClientRect();
						return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('button') === button;
					}));
			})()`
			b.check(canPickCards)
			b.capture("welcome", width)
			if width == 320 {
				b.eval(`document.documentElement.style.fontSize = '200%'`)
				b.check(canPickCards)
				b.capture("welcome-large-text", width)
			}
			b.run(chromedp.Focus(chromedp.CSS(`button[value=timer]`)))
			_, err := chromedp.RunResponse(b.ctx, chromedp.KeyEvent(kb.Enter))
			require.NoError(t, err)
			b.wait(`location.search === '?template=timer' && document.querySelector('#agent-title')?.value === 'Focus timer'`)
			// The form can be populated while the navigation snapshot still
			// intercepts clicks. The transition starts on the first frame.
			b.run(
				chromedp.Evaluate[chromedp.Void]("document.fonts.ready", chromedp.EvalAwaitPromise),
				chromedp.Evaluate[chromedp.Void](`new Promise(resolve => requestAnimationFrame(resolve)).then(() => document.activeViewTransition?.finished)`, chromedp.EvalAwaitPromise),
			)
			b.capture("timer", width)
			if width == 320 {
				b.eval(`document.documentElement.style.fontSize = '200%'`)
				b.check(`document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.route b,.prompt-submit')].every(label => label.scrollWidth <= label.clientWidth)`)
				b.eval(`document.documentElement.style.fontSize = ''`)
			}
			b.eval(`window.titleField = document.querySelector('#agent-title'); window.brief = document.querySelector('#agent-description')`)
			b.check(`brief.value.includes('25 minutes') && document.querySelector('[data-starter=timer]').ariaPressed === 'true'`)
			// The whole title line edits the name. Enter takes the next step
			// into the prefilled prompt without starting a build.
			b.run(chromedp.Click(chromedp.CSS(".prompt-title .ph-pencil-simple")))
			b.check(`document.activeElement === titleField && titleField.getBoundingClientRect().bottom <= brief.getBoundingClientRect().top`)
			b.run(promptEnter())
			b.check(`document.activeElement === brief && brief.value.includes('25 minutes') && titleField.value === 'Focus timer'`)
			b.eval(`titleField.value = 'Writing'; brief.value = 'Give me 40 minutes'`)
			b.run(chromedp.Click(chromedp.CSS("[data-starter=expenses]")))
			b.check(`titleField.value === 'Expense log' && brief.value.includes('bar chart') && location.search === '?template=expenses'`)
			// Pressing a selected card again undoes only the values it supplied.
			const deselected = `!document.querySelector('[data-starter][aria-pressed=true]') && !location.search`
			b.run(chromedp.Click(chromedp.CSS("[data-starter=expenses]")))
			b.check(deselected)
			b.check(`!brief.value && !titleField.value`)
			b.eval(`brief.value = 'My own draft'`)
			b.run(chromedp.Click(chromedp.CSS("[data-starter=checklist]")))
			b.check(`titleField.value === 'Checklist' && brief.value.includes('tasks')`)
			b.run(chromedp.KeyEvent(" "))
			b.check(deselected)
			b.check(`brief.value === 'My own draft' && !titleField.value`)

			b.run(chromedp.Click(chromedp.CSS("[data-starter=timer]")))
			b.check(`titleField.value === 'Writing' && brief.value === 'Give me 40 minutes'`)
			b.run(chromedp.Click(chromedp.CSS("[data-starter=timer]")))
			b.check(deselected)
			b.check(`titleField.value === 'Writing' && brief.value === 'Give me 40 minutes'`)

			b.eval(`titleField.value = ''`)
			b.run(chromedp.Click(chromedp.CSS("[data-starter=checklist]")))
			b.eval(`brief.value = 'Keep track of my garden chores'`)
			b.run(chromedp.Click(chromedp.CSS("[data-starter=checklist]")))
			b.check(deselected)
			b.check(`brief.value === 'Keep track of my garden chores' && !titleField.value && !sessionStorage.getItem('exhibit:modify-build-brief')`)
			b.run(chromedp.Navigate(app.URL+"/new?template=unknown"), chromedp.WaitVisible(chromedp.CSS("#agent-description")))
			b.check(`!document.querySelector('#agent-description').value && !document.querySelector('.starter[aria-pressed=true]')`)
		})
	}
	owned, err := ro.cfg.Store.HasOwnedArtifacts(t.Context(), defaultOwnerID)
	require.NoError(t, err)
	require.False(t, owned)
}
