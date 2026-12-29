package api

import (
	"context"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/chromium"
	"github.com/momja/Jigsmith/internal/chromium/chromiumtest"
	"github.com/stretchr/testify/require"
)

// The missing-key notice shares a stack that takes clicks only while it shows
// something, so hiding it has to give the artifact its clicks back (Exh-z0gc).
func TestModifyKeyNoticeBrowser(t *testing.T) {
	t.Parallel()
	browser, err := chromium.New(chromiumtest.Start(t))
	require.NoError(t, err)
	r := newTestRouter(t)
	r.cfg.Agent = &agent.Manager{}
	id := createArtifact(t, r, map[string]any{"title": "Water", "body": "<title>Water</title>"})
	server := httptest.NewServer(r)
	defer server.Close()
	r.cfg.AppOrigin = server.URL

	for _, width := range []int64{390, 1280} {
		t.Run(fmt.Sprint(width), func(t *testing.T) {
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
			const clicksPass = `!document.elementFromPoint(innerWidth / 2, 6).closest('.pip-notices')`
			const tallEnough = `(id => document.querySelector(id).getBoundingClientRect().height >= 44)`

			run(chromedp.EmulateViewport(width, 844), chromedp.Navigate(server.URL+"/artifacts/"+id))
			check(clicksPass)

			run(chromedp.Navigate(server.URL+"/artifacts/"+id+"?modify=1"),
				chromedp.WaitVisible(chromedp.CSS(`#modify-key-needed`)))
			check(tallEnough + `('#modify-key-needed a')`)

			// The way into the conversation differs between phone and desktop.
			opener := `#modify-conversation-open`
			if width < 768 {
				opener = `#modify-grabber`
			}
			run(chromedp.Click(chromedp.CSS(opener)),
				chromedp.WaitVisible(chromedp.CSS(`#modify-workspace`)))
			check(`!document.querySelector('#modify-key-needed').getClientRects().length`)
			check(clicksPass)
			check(tallEnough + `('#modify-workspace')`)
			check(`(link => { link.hidden = true; return !link.getClientRects().length; })(document.querySelector('#modify-workspace'))`)
		})
	}
}
