package api

import (
	"fmt"
	"html/template"
	"net/http"
	"time"

	"github.com/momja/Jigsmith/internal/messages"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/momja/Jigsmith/internal/tile"
)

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
