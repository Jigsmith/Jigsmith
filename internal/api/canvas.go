package api

import (
	"fmt"
	"html/template"
	"net/http"
	"sync"
	"time"

	"github.com/momja/Jigsmith/internal/messages"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/momja/Jigsmith/internal/tile"
)

// Each visible canvas holds one stream, regardless of its window count.
// An HTTP/1.1 browser commonly has six connections to the app. Reserve at
// least two for short requests even if several canvases share one login.
// Static-token instances share one budget. Never retain an inactive key.
type canvasStreams struct {
	mu     sync.Mutex
	active map[string]int
}

func (s *canvasStreams) acquire(login string) (release func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active[login] >= 4 {
		return nil
	}
	if s.active == nil {
		s.active = make(map[string]int)
	}
	s.active[login]++
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.active[login]--
		if s.active[login] == 0 {
			delete(s.active, login)
		}
	}
}

type canvasItem struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Glance   bool   `json:"glance,omitempty"`
	Initials string `json:"initials"`
	Hue      int    `json:"hue"`
}

// A preview and a newly opened viewer can start with different state even
// when the viewer itself never receives a live update. Compare only the
// same viewer's effective rows and widget, after the normal access check.
func (ro *Router) canvasRevision(r *http.Request, a *store.Artifact) string {
	if a.WidgetBlobID == "" || publicVisitor(r.Context()) {
		return ""
	}
	principal := a.StatePrincipal(stateViewer(r))
	state := ro.stateFeed.Revision(a.ID, int64(principal))
	return store.ContentRevision(a.WidgetBlobID + ":" + state)
}

// Only the index travels with the page. The existing viewer and glance
// endpoints check access again when the canvas actually needs a document.
func (ro *Router) canvas(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Add("Vary", "Cookie")
	viewer := store.ViewerID(ownerIDFromCtx(r.Context()))
	entries, err := ro.cfg.Store.ReadableArtifactIndex(r.Context(), viewer)
	if err != nil {
		serverError(w, r, "canvas index", err)
		return
	}
	look, err := ro.libraryTheme(r)
	if err != nil {
		serverError(w, r, "canvas theme", err)
		return
	}
	items := make([]canvasItem, len(entries))
	for i, entry := range entries {
		items[i] = canvasItem{entry.ID, entry.Title, entry.HasGlance, tile.Monogram(entry.Title), tile.Hue(entry.ID)}
	}
	loc := requestLocale(r)
	header := appHeaderView{
		Title: messages.Text(loc, "server.api.canvas.title"), Logo: headerLogo,
		Actions: []appHeaderAction{
			{Href: "/", Icon: "ph-house", Label: messages.Text(loc, "server.api.appheader.library"), IconOnly: true},
			{ID: "canvas-help", Icon: "ph-question", Label: messages.Text(loc, "server.api.canvas.help"), IconOnly: true},
			{ID: "canvas-find", Icon: "ph-magnifying-glass", Label: messages.Text(loc, "server.api.canvas.find"), Primary: true},
		},
	}
	page, err := renderPage(loc, "canvas", struct {
		pageCredentials
		Header      appHeaderView
		Items       []canvasItem
		Theme       string
		Favicon     template.URL
		PictureTime int64
	}{ro.pageCredentials(r), header, items, look, template.URL(faviconDataURI), time.Now().UnixMilli()})
	if err != nil {
		serverError(w, r, "render canvas", err)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	fmt.Fprint(w, page)
}
