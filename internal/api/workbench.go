package api

import (
	"fmt"
	"html/template"
	"net/http"
	"net/url"
	"strconv"

	"github.com/momja/Jigsmith/internal/messages"
	"github.com/momja/Jigsmith/internal/store"
)

// Workbench shares the gallery's viewer selection, authorization, star
// preferences and preview lifecycle. Only the layout is local to the browser.
func (ro *Router) workbench(w http.ResponseWriter, r *http.Request) {
	offset, err := strconv.Atoi(r.URL.Query().Get("offset"))
	if err != nil || offset < 0 || offset > int(^uint(0)>>1)-galleryPageSize {
		offset = 0
	}
	gallery := galleryDefinition{
		// No cumulative scroll restoration here. Keep every page bounded,
		// even when a standard gallery URL's visible parameter is present.
		ID: "workbench", FragmentPath: "/workbench",
		NoFilters: true, Select: selectWorkbench,
	}
	grid, err := ro.loadGalleryGrid(r, gallery, offset)
	if err != nil {
		serverError(w, r, "workbench", err)
		return
	}
	creds := ro.pageCredentials(r)
	header := galleryHeader(grid, false, creds.Clerk)
	header.Search = nil
	header.Title = messages.Text(requestLocale(r), "server.api.workbench.title")
	if creds.ReadOnly {
		header.Actions = nil
	}
	page := struct {
		galleryPageData
		Previous string
		Starred  bool
	}{galleryPageData: galleryPageData{
		Grid: grid, Header: header, Favicon: template.URL(faviconDataURI), pageCredentials: creds,
	}, Starred: grid.Parameters.Has("starred")}
	if offset > 0 {
		page.Previous = grid.url(gallery.FragmentPath, max(0, offset-galleryPageSize))
	}
	name := "workbench"
	if r.Header.Get("X-Jigsmith-Workbench") == "cards" {
		name = "workbenchCards"
	}
	body, err := renderPage(requestLocale(r), name, page)
	if err != nil {
		serverError(w, r, "render workbench", err)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Add("Vary", "X-Jigsmith-Workbench")
	fmt.Fprint(w, body)
}

func selectWorkbench(ro *Router, r *http.Request, offset, limit int, query string) ([]galleryCard, url.Values, error) {
	viewer := ownerIDFromCtx(r.Context())
	params := url.Values{}
	if r.URL.Query().Get("starred") == "1" && !publicVisitor(r.Context()) {
		params.Set("starred", "1")
	}
	artifacts, err := ro.cfg.Store.ListViewerGallery(r.Context(), store.ViewerID(viewer), store.ViewerGalleryOptions{
		Query: query, StarredOnly: params.Has("starred"), Limit: limit, Offset: offset,
	})
	return readableGalleryCards(artifacts, viewer, ro.renderURLs(r)), params, err
}
