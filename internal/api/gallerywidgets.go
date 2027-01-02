package api

import (
	"io"
	"net/http"
	"strings"

	"github.com/momja/Jigsmith/internal/store"
)

// WebKit paints SVG images with a light color scheme even on a dark card.
// Keep its native frame canvas until the image can match the host. This is
// only a presentation choice. The render origin independently checks access.
func (ro *Router) galleryImageEligibility(r *http.Request) func(string) (bool, bool) {
	ua := r.UserAgent()
	if strings.Contains(ua, "AppleWebKit/") && !strings.Contains(ua, "Chrome/") && !strings.Contains(ua, "Chromium/") {
		return nil
	}
	return ro.widgetImages.Classify
}

// Only a freshly authorized listing or viewport refresh may unlock a
// placeholder. Wrapped frames have no preview ID.
func (ro *Router) authorizePicture(view *widgetView, session string, viewer int64) {
	if session != "" && view.PreviewID != "" && !view.Image {
		view.PictureKey = ro.tokens.GalleryPictureKey(session, view.PreviewID, viewer)
	}
}

// openGalleryWidget refreshes the short-lived render credential when an
// offscreen gallery widget is brought back. Its iframe remains sandboxed and
// the final document is still served exclusively by the render origin.
func (ro *Router) openGalleryWidget(w http.ResponseWriter, r *http.Request) {
	if !trustedFrameRefresh(w, r) {
		return
	}
	id := urlParamID(r, "artifactID")
	a, err := ro.cfg.Store.GetArtifact(r.Context(), ownerIDFromCtx(r.Context()), id)
	if !ro.widgetAvailable(w, r, a, err) {
		return
	}
	ro.refreshWidget(w, r, a, ro.renderURLs(r))
}

func (ro *Router) widgetAvailable(w http.ResponseWriter, r *http.Request, a *store.Artifact, err error) bool {
	w.Header().Set("Cache-Control", "no-store")
	partial := r.Header.Get("HX-Request") == "true"
	switch {
	case err != nil && partial:
		fragmentServerError(w, r, "gallery widget lookup", err)
	case err != nil:
		serverError(w, r, "gallery widget lookup", err)
	case a == nil && partial:
		fragmentNotFound(w, r)
	case a == nil:
		ro.notFound(w, r)
	default:
		return true
	}
	return false
}

func (ro *Router) refreshWidget(w http.ResponseWriter, r *http.Request, a *store.Artifact, urls renderURLs) {
	// Images load only from the render origin. Re-entry always requests
	// a fresh well so the app can choose the current sandbox.
	if r.Header.Get("Sec-Fetch-Dest") == "image" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	partial := r.Header.Get("HX-Request") == "true"
	// Only a normal return to the viewport asks to reuse a preview. A
	// reader or a decode error always gets the full accessible document.
	var view widgetView
	if partial && r.Header.Get("X-Jigsmith-Preview") == "true" {
		view = newGalleryWidgetView(a, urls)
		ro.authorizePicture(&view, ro.galleryPictureSession(r), ownerIDFromCtx(r.Context()))
	} else {
		view = newWidgetView(a, urls)
	}
	// A returning frame or failed image may need a different wrapper now.
	// Return current markup and the reuse key together. An old key from
	// the browser can never select the viewer, the sandbox or the wrapper.
	if partial {
		if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.Header.Get("X-Jigsmith-Canvas") == "true" {
			w.Header().Set("X-Jigsmith-Canvas-Revision", ro.canvasRevision(r, a))
		}
		if view.URL == "" {
			// Keep the existing well and observer. The glance can be
			// recreated before this card next enters the viewport.
			w.WriteHeader(http.StatusNoContent)
			return
		}
		view.ReloadURL = r.URL.Path
		ro.writeFragment(w, r, "cardWidget", view)
		return
	}
	if view.Wrapped {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", widgetFramePolicy(view.URL)+"; frame-ancestors 'self'")
		_, _ = io.WriteString(w, view.FrameDocument(requestLocale(r)))
		return
	}
	if view.URL == "" {
		// A removed widget still follows the ordinary render-origin 404.
		view.URL = urls.widget(a.ID)
	}
	http.Redirect(w, r, view.URL, http.StatusFound)
}

// Recipients refresh widget credentials through viewer access, leaving the
// owner accessor and its callers unchanged.
func (ro *Router) openReadableGalleryWidget(w http.ResponseWriter, r *http.Request) {
	if !trustedFrameRefresh(w, r) {
		return
	}
	urls := ro.renderURLs(r)
	a, err := ro.cfg.Store.GetArtifactReadableBy(r.Context(), store.ViewerID(urls.viewerID), urlParamID(r, "artifactID"))
	if !ro.widgetAvailable(w, r, a, err) {
		return
	}
	ro.refreshWidget(w, r, a, urls.ownedBy(a.OwnerID))
}
