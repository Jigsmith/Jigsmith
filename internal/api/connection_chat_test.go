package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/chromium"
	"github.com/momja/Jigsmith/internal/chromium/chromiumtest"
	"github.com/momja/Jigsmith/internal/connectors"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/require"
)

func newConnectionDirectory(t *testing.T) (*Router, string) {
	t.Helper()
	ro := newTestRouter(t)
	ro.cfg.Relay.Enabled = true
	ro.cfg.Agent = &agent.Manager{} // the handoff must not start a session
	st := ro.cfg.Store.(*store.SQLiteStore)
	apps := map[string]connectors.VendorProvider{}
	for key, name := range map[string]string{
		"work": "Linear", "notion": "Notion", "slack": "Slack", "gmail": "Gmail",
		"googlecalendar": "Google Calendar", "googledrive": "Google Drive",
		"github": "GitHub", "figma": "Figma", "spotify": "Spotify",
	} {
		apps[key] = connectors.VendorProvider{Name: name, Engine: "composio", AuthConfigID: "ac_fixture", Origins: []string{"https://" + key + ".example.test"}}
	}
	apps["work"] = connectors.VendorProvider{Name: "Linear", Toolkit: "linear", Engine: "composio", AuthConfigID: "ac_fixture", Origins: []string{"https://api.linear.app"}}
	ro.cfg.Connections = connectors.New(connectors.Config{Store: st, Box: ro.cfg.Secrets, VendorEnabled: true,
		Vendor: connectors.VendorConfig{ComposioAPIKey: "fixture-only", UserNamespace: "fixture", Providers: apps}})
	ro.cfg.ConnectionPolicy = ro.cfg.Connections
	id := createArtifact(t, ro, map[string]any{"title": "Team planner", "body": "<h1>Team planner</h1>"})
	seedSavedConnection(t, ro, store.ConnectionRecord{
		ID: "linear-team", OwnerID: 1, Name: "Linear", Provider: "work", Kind: "vendor", Engine: "composio", ExternalRef: "ca_private_fixture",
		RecipeJSON: `{"origins":["https://api.linear.app"],"vendor_provider":"work","vendor_spec":{"engine":"composio","delivery_mode":"forward","origins":["https://api.linear.app"]}}`,
	}, `{"vendor_connection_id":"ca_private_fixture"}`)
	return ro, id
}

func TestConnectionChatChecksLinkAndSiteOnEntry(t *testing.T) {
	ro, id := newConnectionDirectory(t)
	ctx := t.Context()
	st := ro.cfg.Store.(*store.SQLiteStore)
	page := func(query string) string {
		w := doJSON(t, ro, http.MethodGet, "/artifacts/"+id+"?modify=1&"+query, nil)
		require.Equal(t, 200, w.Code)
		require.NotContains(t, w.Body.String(), "ca_private_fixture")
		return w.Body.String()
	}
	const q = "connection=linear-team"
	require.NotContains(t, page(q), "modify-connection")
	second := doJSON(t, ro, http.MethodGet, "/connections?provider=vendor%3Awork", nil)
	require.Contains(t, second.Body.String(), `name="name" value="Linear 2"`)
	_, err := ro.cfg.Connections.Grant(ctx, 1, id, connectors.GrantRequest{ConnectionID: "linear-team"})
	require.NoError(t, err)
	require.NotContains(t, page(q), "modify-connection")
	directory := doJSON(t, ro, http.MethodGet, "/connections?artifact="+id, nil)
	require.Contains(t, directory.Body.String(), "Needs permission")
	require.NotContains(t, directory.Body.String(), "?modify=1")
	require.NoError(t, st.SetOriginDecision(ctx, 1, id, "https://api.linear.app", store.DecisionAllow, "test"))
	require.Contains(t, page(q), `aria-label="Remove Linear from this message"`)
	for _, query := range []string{"connection=evil", q + "&build=1", q + "&conversation=old", q + "&saved_session=old"} {
		require.NotContains(t, page(query), "modify-connection")
	}
	app, err := ro.promptConnection(ctx, 1, id, "linear-team")
	require.NoError(t, err)
	require.Equal(t, "Linear", app)
	require.NoError(t, st.MarkVendorConnectionReconnect(ctx, 1, "linear-team"))
	require.NotContains(t, page(q), "modify-connection")
	app, err = ro.promptConnection(ctx, 1, id, "linear-team")
	require.NoError(t, err)
	require.Empty(t, app)
	ro.cfg.Agent = nil
	require.NotContains(t, doJSON(t, ro, http.MethodGet, "/connections?artifact="+id, nil).Body.String(), "?modify=1")
}

func TestConnectionsToChatBrowser(t *testing.T) {
	t.Parallel()
	ro, id := newConnectionDirectory(t)
	app := httptest.NewServer(ro)
	defer app.Close()
	ro.cfg.AppOrigin = app.URL
	render := httptest.NewServer(ro.RenderHandler(testRenderStore(ro)))
	defer render.Close()
	ro.cfg.RenderOrigin = render.URL
	browser, err := chromium.New(chromiumtest.Start(t))
	require.NoError(t, err)
	tab, closeTab, err := browser.Tab(context.Background())
	require.NoError(t, err)
	defer closeTab()
	ctx, cancel := context.WithTimeout(tab, 80*time.Second)
	defer cancel()
	journey := connectionBrowser{t, ctx}
	run, wait := journey.run, journey.wait
	for _, width := range []int64{1280, 390, 320} {
		journey.viewport(width)
		capture := func(step string) {
			t.Helper()
			wait(`document.documentElement.scrollWidth <= innerWidth && document.getAnimations().length === 0 && [...document.querySelectorAll('.connection-icon img')].every(i=>i.naturalWidth>0)`)
			journey.capture(step, width)
		}
		run(chromedp.Navigate(app.URL + "/connections"))
		wait(`document.querySelectorAll('.connect-row').length === 9 && document.querySelector('.connection-details img').src.includes('linear-icon.svg')`)
		capture("apps")
		run(chromedp.SendKeys(chromedp.CSS(`.connect-search input`), "slack"))
		wait(`document.querySelectorAll('.connect-row:not([hidden])').length === 1`)
		followConnectionStep(t, ctx, `a[aria-label="Connect Slack"]`)
		wait(`document.querySelector('#connection-name')?.value === "Slack"`)
		capture("signin")
		run(chromedp.Navigate(app.URL + "/connections?artifact=" + id))
		wait(`!!document.querySelector('[aria-label="Link Linear to Team planner"]')`)
		capture("artifact")
		require.NoError(t, ro.cfg.Store.UpdateArtifact(ctx, 1, id, map[string]any{"network_unrestricted": width == 390}))
		followConnectionStep(t, ctx, `[aria-label="Link Linear to Team planner"]`)
		wait(`!!document.querySelector('.grant-form')`)
		if width == 390 {
			wait(`document.querySelector('.connect-network-warning')?.innerText.includes('any site')`)
		}
		capture("review")
		grants, err := ro.cfg.Connections.Grants(ctx, 1, id)
		require.NoError(t, err)
		require.Empty(t, grants)
		if width == 390 {
			run(chromedp.Click(chromedp.CSS(`[name="approve_origins"]`)))
		}
		followConnectionStep(t, ctx, ".grant-form button")
		if width == 390 {
			// Linking without site permission must not offer a broken chat handoff.
			wait(`document.getAnimations().length === 0 && document.querySelector('.grant-form button')?.innerText === "Allow access" && !document.querySelector('a[href*="modify=1"]')`)
			capture("permission")
			followConnectionStep(t, ctx, ".grant-form button")
		}
		wait(`document.querySelector('a[href*="modify=1"] span')?.innerText === 'Build with connection'`)
		capture("linked")
		followConnectionStep(t, ctx, `a[href*="modify=1"]`)
		wait(`document.querySelector('#modify-mode')?.dataset.surface === 'artifact' && document.activeElement.id === 'modify-request' && !document.activeElement.value && !location.search`)
		wait(`document.querySelector('#modify-compose #modify-connection img')?.naturalWidth > 0 && document.querySelector('#modify-send').disabled && !document.querySelector('#messages').childElementCount`)
		capture("build")
		run(chromedp.SendKeys(chromedp.CSS("#modify-request"), "Show my open tasks"))
		capture("draft")
		if width < 760 {
			run(chromedp.Click(chromedp.CSS("#modify-grabber")))
		} else {
			run(chromedp.Click(chromedp.CSS("#modify-conversation-open")))
		}
		wait(`document.querySelector('#modify-reply #modify-connection')?.offsetHeight >= 44 && document.querySelector('#modify-reply-text').value === 'Show my open tasks'`)
		capture("chat")
		if width == 390 {
			run(chromedp.Evaluate[chromedp.Void](`(() => {
				const field = document.querySelector('#modify-reply-text');
				field.focus();
				field.setSelectionRange(0, 0);
				field.dispatchEvent(new KeyboardEvent('keydown', {key:'Backspace', bubbles:true}));
			})()`))
		} else {
			run(chromedp.Click(chromedp.CSS("#modify-connection")))
		}
		wait(`!document.querySelector('#modify-connection').offsetHeight && document.activeElement.id === 'modify-reply-text' && document.activeElement.value === 'Show my open tasks' && !document.querySelector('#messages').childElementCount`)
		capture("removed")
		run(chromedp.Navigate(app.URL + "/connections?artifact=" + id))
		wait(`!!document.querySelector('.connection-grant [aria-label="Build with Linear"]')`)
		capture("linked-list")
		if width == 320 {
			run(chromedp.Navigate(app.URL + "/connections?artifact=" + id + "&connection=linear-team"))
			wait(`document.getAnimations().length === 0 && !!document.querySelector('#connection-access [data-action="connections#ungrant"]')`)
			followConnectionStep(t, ctx, `[data-action="connections#ungrant"]`)
			wait(`!location.search.includes('connection=') && !!document.querySelector('a[href="/artifacts/` + id + `"]')`)
		} else {
			run(chromedp.Click(chromedp.CSS(".connection-grant summary")), chromedp.Click(chromedp.CSS(`[data-action="connections#ungrant"]`)))
		}
		wait(`!document.querySelector('.connection-grant') && !!document.querySelector('[aria-label="Link Linear to Team planner"]')`)
		require.NoError(t, ro.cfg.Store.DeleteOriginDecision(ctx, 1, id, "https://api.linear.app"))
	}

	// A requested app has a single entry and is still searchable.
	_, err = ro.cfg.Connections.Requests().RequestArtifactConnection(ctx, 1, id, "slack", "Show my channels.")
	require.NoError(t, err)
	run(chromedp.Navigate(app.URL+"/connections?artifact="+id), chromedp.WaitVisible(chromedp.CSS(".connect-search input")))
	wait(`!document.activeViewTransition && !!document.querySelector('[aria-label="Review Slack"]')`)
	run(chromedp.SendKeys(chromedp.CSS(".connect-search input"), "slack"))
	wait(`document.querySelectorAll('[data-search]:not([hidden])').length === 1 &&
		document.querySelector('[aria-label="Review Slack"]')?.offsetHeight >= 44 &&
		document.querySelector('[data-connections-target="noMatches"]').hidden`)
}

// Exercise the same single-account references as existing Build with connection links.
func (ro *Router) promptConnection(ctx context.Context, ownerID int64, artifactID, connectionID string) (string, error) {
	apps, err := ro.resolvePromptApps(ctx, ownerID, artifactID, []string{"linked:" + connectionID})
	if err != nil || len(apps) == 0 {
		return "", err
	}
	return apps[0].App, nil
}

func TestPromptAppsRequireCurrentAccessToEveryLink(t *testing.T) {
	ro, id := newConnectionDirectory(t)
	ctx := t.Context()
	directory, err := ro.promptApps(ctx, defaultOwnerID, nil)
	require.NoError(t, err)
	require.Len(t, directory, 9)
	require.Equal(t, "Linear", directory[0].App)
	require.True(t, directory[0].Saved)
	require.False(t, directory[0].Linked())
	linear, other := directory[0].Ref, directory[1].Ref
	resolve := func(refs ...string) promptApps {
		t.Helper()
		apps, err := ro.resolvePromptApps(ctx, defaultOwnerID, id, refs)
		require.NoError(t, err)
		return apps
	}
	const link = "linked:linear-team"
	require.Empty(t, resolve(other, link), "a saved account is not an approved link")
	require.Empty(t, resolve(linear, linear))
	require.Empty(t, resolve(other, "app:someone-elses-service"))
	chosen := resolve(other, linear)
	require.Len(t, chosen, 2)
	require.Equal(t, directory[1].App, chosen[0].App)
	require.Empty(t, chosen[1].Account)

	_, err = ro.cfg.Connections.Grant(ctx, defaultOwnerID, id, connectors.GrantRequest{ConnectionID: "linear-team"})
	require.NoError(t, err)
	require.Empty(t, resolve(other, link), "a grant still needs site approval")
	origin := "https://api.linear.app"
	require.NoError(t, ro.cfg.Store.SetOriginDecision(ctx, defaultOwnerID, id, origin, store.DecisionAllow, "test"))
	chosen = resolve(other, link)
	require.Len(t, chosen, 2)
	require.False(t, chosen[0].Linked())
	require.True(t, chosen[1].Linked())
	require.Equal(t, "Linear", chosen[1].App)
	require.NoError(t, ro.cfg.Store.DeleteOriginDecision(ctx, defaultOwnerID, id, origin))
	require.Empty(t, resolve(link, other), "an attachment cannot silently downgrade to a suggestion")
	ro.cfg.Relay.Enabled = false
	require.Empty(t, resolve(linear))
}

func TestPromptAppsKeepCustomAccountsPrivate(t *testing.T) {
	in := newGrantedInstance(t)
	in.ro.cfg.Agent = &agent.Manager{}
	pickerAccount(t, in.ro, in.ownerTwo)
	const host = "reading.example.test"
	page := in.get(t, "/new", in.cookieTwo)
	require.Equal(t, http.StatusOK, page.Code)
	require.Contains(t, page.Body.String(), `data-app-label="`+host+`"`)
	require.NotContains(t, page.Body.String(), "private-picker-secret")
	require.NotContains(t, page.Body.String(), "Reading list")
	require.NotContains(t, in.get(t, "/new", in.cookieOne).Body.String(), host)
	require.NotContains(t, in.get(t, "/artifacts/"+in.granted+"?modify=1", in.cookieTwo).Body.String(), host)
	apps, err := in.ro.promptApps(t.Context(), in.ownerTwo, nil)
	require.NoError(t, err)
	for _, app := range apps {
		if app.App != host {
			continue
		}
		for _, tc := range []struct {
			owner    int64
			artifact string
			want     int
		}{{in.ownerTwo, in.artifactTwo, 1}, {in.ownerOne, in.granted, 0}, {in.ownerTwo, in.granted, 0}} {
			resolved, err := in.ro.resolvePromptApps(t.Context(), tc.owner, tc.artifact, []string{app.Ref})
			require.NoError(t, err)
			require.Len(t, resolved, tc.want)
		}
		return
	}
	t.Fatal("missing saved service")
}
