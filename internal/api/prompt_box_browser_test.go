package api

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"
	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/connectors"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/require"
)

// Send Enter with its text on keydown. chromedp.KeyEvent sends an
// unconditional second character event, even when our picker prevented the
// Enter. That inserts a spurious newline into the still-focused textarea.
func promptEnter() chromedp.Action[chromedp.Void] {
	return chromedp.Func(func(ctx context.Context, t *chromedp.Target) error {
		event := input.DispatchKeyEventParams{Key: "Enter", Code: "Enter", WindowsVirtualKeyCode: 13,
			Type: kb.KeyDown, Text: "\r", UnmodifiedText: "\r"}
		if _, err := cdp.Call(ctx, t, input.DispatchKeyEvent, event); err != nil {
			return err
		}
		event.Type, event.Text, event.UnmodifiedText = kb.KeyUp, "", ""
		_, err := cdp.Call(ctx, t, input.DispatchKeyEvent, event)
		return err
	})
}

// The same keyboard and touch choices operate on a native field on all
// three surfaces. Picking context must not create anything or start a turn.
func TestPromptBoxBrowser(t *testing.T) {
	t.Parallel()
	ro, id := newConnectionDirectory(t)
	ro.cfg.PlatformAgentKey = &PlatformKey{}
	_, err := ro.cfg.Connections.Grant(t.Context(), defaultOwnerID, id, connectors.GrantRequest{ConnectionID: "linear-team"})
	require.NoError(t, err)
	require.NoError(t, ro.cfg.Store.SetOriginDecision(t.Context(), defaultOwnerID, id, "https://api.linear.app", store.DecisionAllow, "test"))
	app := serveInferenceBrowser(t, ro, 0)
	for _, width := range []int64{390, 320, 1280} {
		t.Run(fmt.Sprint(width), func(t *testing.T) {
			b := newModalBrowser(t, width)
			journey := connectionBrowser{t, b.ctx}
			journey.viewport(width)
			b.run(chromedp.Navigate(app.URL+"/new"), chromedp.WaitVisible(chromedp.CSS("#agent-description")))
			b.eval(`window.promptField = document.querySelector('#agent-description'); window.picker = document.querySelector('#prompt-menu')`)
			b.check(`document.documentElement.scrollWidth <= innerWidth && !document.querySelector('#prompt-tags').offsetHeight`)
			b.check(`document.querySelector('.prompt-apps').getBoundingClientRect().right <= document.querySelector('.prompt-submit').getBoundingClientRect().left &&
				(innerWidth < 390 || document.querySelector('.prompt-apps span').offsetWidth > 0)`)
			journey.capture("create", width)
			b.run(chromedp.SendKeys(chromedp.CSS("#agent-description"), "/tim"))
			b.wait(`!picker.hidden && picker.querySelector('[aria-selected=true]').dataset.command === 'timer'`)
			b.run(promptEnter())
			b.check(`location.search === '?template=timer' && promptField.value.includes('25 minutes') && picker.hidden`)
			b.run(chromedp.Click(chromedp.CSS("[data-starter=timer]")))
			b.check(`!promptField.value && !location.search`)
			b.run(chromedp.SendKeys(chromedp.CSS("#agent-description"), "Show my week @cale"))
			b.wait(`!picker.hidden && picker.querySelector('[aria-selected=true]')?.dataset.appName === 'Google Calendar'`)
			b.check(`[...picker.querySelectorAll('[role=option]')].filter(o => o.offsetHeight).length === 1`)
			journey.capture("mention", width)
			b.run(promptEnter())
			b.check(`promptField.value === 'Show my week ' && document.activeElement === promptField && picker.hidden &&
				document.querySelector('#prompt-tags').innerText.includes('Google Calendar')`)
			b.run(chromedp.Click(chromedp.CSS(".prompt-apps")))
			b.wait(`!picker.hidden && !document.querySelector('#prompt-search').hidden && document.querySelector('#prompt-options [data-app-name="Google Calendar"]').hidden`)
			b.check(`picker.getBoundingClientRect().left >= 0 && picker.getBoundingClientRect().right <= innerWidth && picker.getBoundingClientRect().bottom <= innerHeight`)
			journey.capture("picker", width)
			// The exposed build button is outside the popup. The first
			// press just dismisses it and the next one reaches the form.
			b.eval(`window.submitted = false;
				document.querySelector('#agent-panel').addEventListener('submit', event => {
					event.preventDefault();
					event.stopImmediatePropagation();
					window.submitted = true;
				}, {capture: true, once: true})`)
			b.run(chromedp.Click(chromedp.CSS("#agent-panel .prompt-submit")))
			b.check(`picker.hidden && !window.submitted && promptField.value === 'Show my week '`)
			b.run(chromedp.Click(chromedp.CSS("#agent-panel .prompt-submit")))
			b.check(`window.submitted`)
			b.run(chromedp.Click(chromedp.CSS(".prompt-apps")))
			b.run(chromedp.SendKeys(chromedp.CSS("#prompt-search"), "lin"), chromedp.Click(chromedp.CSS(`#prompt-options [data-app-name="Linear"]`)))
			b.check(`promptField.value === 'Show my week ' && document.activeElement === promptField &&
				document.querySelectorAll('.prompt-chip:not([hidden])').length === 2 &&
				document.querySelector('#prompt-tags').scrollWidth === document.querySelector('#prompt-tags').clientWidth`)
			journey.capture("scoped", width)
			b.run(chromedp.Click(chromedp.CSS("[data-mode=paste]")), chromedp.Click(chromedp.CSS("[data-mode=agent]")))
			b.check(`promptField.value === 'Show my week ' && document.querySelectorAll('.prompt-chip:not([hidden])').length === 2`)
			b.eval("promptField.setSelectionRange(0, 0)")
			b.run(chromedp.KeyEvent(kb.Backspace))
			b.check(`document.querySelector('.prompt-chip:not([hidden])').innerText === 'Google Calendar' && promptField.value === 'Show my week '`)
			b.run(chromedp.Click(chromedp.CSS(".prompt-chip:not([hidden])")), chromedp.Click(chromedp.CSS(".prompt-actions")))
			b.wait(`!picker.hidden && picker.querySelector('[aria-selected=true]').dataset.command === 'connect'`)
			b.check(`document.activeElement.id === 'prompt-options' &&
				document.activeElement.getAttribute('aria-activedescendant') === picker.querySelector('[aria-selected=true]').id`)
			journey.capture("shortcuts", width)
			b.run(chromedp.KeyEvent(kb.ArrowDown), promptEnter())
			b.check(`document.activeElement.id === 'agent-title' && picker.hidden && document.querySelector('#prompt-tags').hidden`)
			b.eval("promptField.setSelectionRange(promptField.value.length, promptField.value.length)")
			b.run(chromedp.SendKeys(chromedp.CSS("#agent-description"), "/connect"), promptEnter())
			b.check(`document.activeElement.id === 'prompt-search' && promptField.value === 'Show my week ' && !picker.hidden`)
			b.run(chromedp.KeyEvent(kb.Escape))
			b.check(`picker.hidden && document.activeElement === promptField && !location.search`)
			b.run(chromedp.Navigate(app.URL + "/artifacts/" + id + "?modify=1&connection=linear-team"))
			b.wait(`document.querySelector('#modify-mode')?.dataset.intent === 'modify' && document.activeElement.id === 'modify-request' && !document.activeViewTransition`)
			b.run(chromedp.Click(chromedp.CSS("#modify-connection")))
			b.run(chromedp.SendKeys(chromedp.CSS("#modify-request"), "Add issues @lin"))
			b.wait(`!document.querySelector('#prompt-menu').hidden`)
			b.run(promptEnter())
			b.check(`document.querySelector('#modify-request').value === 'Add issues ' && document.querySelector('#modify-compose .prompt-chip').innerText === 'Linear'`)
			b.check(`document.documentElement.scrollWidth <= innerWidth && document.querySelector('#modify-request').offsetWidth > 120`)
			journey.capture("modify", width)
			if width < 760 {
				// Search takes focus from the floating bar. Simulate a phone
				// keyboard that shrinks only the visual viewport, then filter
				// down to the short list that used to drop below the keyboard.
				b.run(chromedp.Click(chromedp.CSS("#modify-compose .prompt-actions")),
					chromedp.Click(chromedp.CSS(`#prompt-options [data-command=connect]`)))
				b.eval(`Object.defineProperty(visualViewport, 'height', {configurable:true, value:540});
					visualViewport.dispatchEvent(new Event('resize'))`)
				b.run(chromedp.SendKeys(chromedp.CSS("#prompt-search"), "notion"))
				b.wait(`(() => {
					const menu = document.getElementById('prompt-menu');
					const box = menu.getBoundingClientRect();
					return menu.querySelector('[aria-selected=true]')?.dataset.appName === 'Notion' &&
						box.top >= visualViewport.offsetTop && box.bottom <= visualViewport.offsetTop + visualViewport.height;
				})()`)
				journey.capture("keyboard", width)
				b.eval(`delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize'))`)
				b.run(chromedp.Click(chromedp.CSS("#modify-send")))
				b.check(`document.getElementById('prompt-menu').hidden && document.getElementById('modify-request').value === 'Add issues ' &&
					document.getElementById('modify-mode').dataset.run === 'idle'`)
			}
			toggle := "#modify-grabber"
			if width >= 760 {
				toggle = "#modify-conversation-open"
			}
			b.run(chromedp.Click(chromedp.CSS(toggle)))
			b.wait(`document.querySelector('#modify-reply #prompt-tags')?.innerText.includes('Linear')`)
			b.run(chromedp.SendKeys(chromedp.CSS("#modify-reply-text"), "@notion"))
			b.wait(`document.querySelector('#prompt-menu [aria-selected=true]')?.dataset.appName === 'Notion'`)
			b.run(promptEnter())
			b.check(`document.querySelectorAll('#modify-reply .prompt-chip:not([hidden])').length === 2 &&
				document.querySelector('#modify-reply-text').value === 'Add issues ' && !document.querySelector('#messages').childElementCount &&
				document.querySelector('#prompt-context').textContent.includes('Linear and Notion') &&
				getComputedStyle(document.querySelector('#modify-reply-text')).outlineStyle === 'none'`)
			journey.capture("reply", width)
			b.run(chromedp.SendKeys(chromedp.CSS("#modify-reply-text"), "/hist"), chromedp.KeyEvent(kb.Escape))
			b.check(`document.querySelector('#prompt-menu').hidden && document.querySelector('#modify-mode').dataset.surface === 'conversation' &&
				document.querySelector('#modify-reply-text').value === 'Add issues /hist'`)
			b.run(chromedp.SendKeys(chromedp.CSS("#modify-reply-text"), "ory"), promptEnter())
			b.wait(`document.querySelector('#modify-mode').dataset.modifyReadingHistory === 'true'`)
			b.run(chromedp.Click(chromedp.CSS("#modify-history-close")))
			b.wait(`document.querySelector('#modify-reply-text').offsetHeight && document.querySelector('#modify-reply-text').value === 'Add issues '`)
			b.run(chromedp.SendKeys(chromedp.CSS("#modify-reply-text"), "/mark"), promptEnter())
			b.wait(`document.querySelector('#modify-mode').dataset.pen === 'on' && document.querySelector('#modify-mode').dataset.surface === 'artifact'`)
			b.check(`document.querySelector('#modify-request').value === 'Add issues ' && document.querySelectorAll('#modify-compose .prompt-chip:not([hidden])').length === 2`)
		})
	}
}

// Run a real Pi session against the local scripted model. The chosen service
// reaches the first request exactly once. Setup still needs a separate review.
func TestBuildWithPromptAppsBrowser(t *testing.T) {
	t.Parallel()
	h := newPiHarness(t)
	ro := h.router
	enableCalendarConnections(ro)
	saveCalendarAccount(t, ro, "private-calendar", "Work account")
	scriptCalendarSuggestion(h, nil)
	app := serveInferenceBrowser(t, ro, 0)
	b := newModalBrowser(t, 390)
	_, err := chromedp.Call(b.ctx, page.AddScriptToEvaluateOnNewDocument, page.AddScriptToEvaluateOnNewDocumentParams{
		Source: `window.addEventListener('pagereveal', event => {
			if (event.viewTransition) event.viewTransition.ready.then(() => {
				window.handoff = document.getAnimations().map(a => a.effect?.pseudoElement).filter(Boolean);
			});
		});`,
	})
	require.NoError(t, err)
	b.run(chromedp.Navigate(app.URL+"/new"),
		chromedp.SendKeys(chromedp.CSS("#agent-title"), "Daybook"),
		chromedp.SendKeys(chromedp.CSS("#agent-description"), "Show my next meetings @cal"),
		promptEnter())
	b.wait(`document.querySelector('#prompt-tags')?.innerText.includes('Google Calendar')`)
	b.check(`!location.search && !document.body.textContent.includes("Work account")`)
	_, err = chromedp.RunResponse(b.ctx, promptEnter())
	require.NoError(t, err)
	b.wait(`document.querySelector('#modify-mode')?.dataset.surface === 'conversation' && !sessionStorage.getItem('exhibit:modify-build-brief')`)
	b.check(`!location.href.includes('team-calendar') && !location.href.includes('meetings')`)
	id, err := chromedp.Run(b.ctx, chromedp.Evaluate[string](`document.querySelector('#modify-mode').dataset.artifactId`))
	require.NoError(t, err)
	// Pi can take longer than a DOM interaction to start on a busy machine.
	b.run(chromedp.Poll[chromedp.Void](`new URLSearchParams(location.search).has('saved_session')`, chromedp.WithPollingTimeout(30*time.Second)))
	session, err := chromedp.Run(b.ctx, chromedp.Evaluate[string](`new URLSearchParams(location.search).get('saved_session')`))
	require.NoError(t, err)
	defer ro.cfg.Agent.Close(defaultOwnerID, session)
	require.Eventually(t, func() bool { return len(h.llm.messagesInRole("user")) > 0 }, 20*time.Second, 50*time.Millisecond)
	b.wait(`document.querySelector('#modify-mode').dataset.run === 'idle' && !!document.querySelector('#agent-connection-requests [data-connection-request]')`)
	b.check(`document.querySelector('#messages .modify-message-user').innerText === 'Show my next meetings' && !document.querySelector('#modify-reply-text').value &&
		document.querySelector('#prompt-tags').hidden && !document.body.innerText.includes('placeholder page')`)
	b.check(`!('onpagereveal' in window) || matchMedia('(prefers-reduced-motion: reduce)').matches ||
		['group', 'new', 'old'].every(part => window.handoff?.includes('::view-transition-' + part + '(artifact-prompt)'))`)
	// Leave room for both the first request and its connection review
	// on a phone, even though the conversation opened before the send.
	b.wait(`(() => {
		const message = document.querySelector('#messages .modify-message-user').getBoundingClientRect();
		const header = document.querySelector('.modify-conversation-head').getBoundingClientRect();
		const review = document.querySelector('#agent-connection-requests [data-connection-request]').getBoundingClientRect();
		const reply = document.querySelector('#modify-reply').getBoundingClientRect();
		return message.top >= header.bottom && message.bottom <= review.top && review.bottom <= reply.top;
	})()`)
	journey := connectionBrowser{t, b.ctx}
	journey.capture("review-first-prompt", 390)
	require.Equal(t, []string{agent.WithAppNotice(agent.WithBuildNotice("Show my next meetings"), "Google Calendar")}, messagesWithRole(lastTurn(t, h.llm), "user"))
	artifact, err := ro.cfg.Store.GetArtifact(t.Context(), defaultOwnerID, id)
	require.NoError(t, err)
	require.Equal(t, "Daybook", artifact.Title)
	require.Empty(t, artifact.NetworkAllowlist)
	grants, err := ro.cfg.Connections.Grants(t.Context(), defaultOwnerID, id)
	require.NoError(t, err)
	require.Empty(t, grants)
	require.NotContains(t, artifactBody(t, ro, id), "team-calendar")
	require.NotContains(t, artifactBody(t, ro, id), "next meetings")
	pending, err := ro.cfg.Store.(*store.SQLiteStore).ListArtifactConnectionRequests(t.Context(), defaultOwnerID, id)
	require.NoError(t, err)
	require.Len(t, pending, 1)
}
