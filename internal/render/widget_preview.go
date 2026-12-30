package render

import (
	_ "embed"
	"encoding/json"
	"strings"

	"github.com/momja/Jigsmith/internal/rendertoken"
	"github.com/momja/Jigsmith/internal/store"
)

// GalleryPreviewID is a comparison key, never an authorization decision.
// Both the listing and the renderer derive it from the artifact they actually
// read. A save between those reads must not label new pixels with an old key.
// Saved values are deliberately absent. They may wait for a manual refresh.
func GalleryPreviewID(signer *rendertoken.Signer, a *store.Artifact, viewer int64, anonymous bool) string {
	if anonymous {
		viewer = 0
	}
	revision, _ := json.Marshal([]any{
		a.ID, a.OwnerID, a.WidgetBlobID, a.SourceBlobID, a.ShareStateMode, anonymous,
		a.Look, a.NetworkAllowlist, a.NetworkUnrestricted,
	})
	return signer.GalleryPreviewID(string(revision), viewer)
}

// GalleryPlaceholderID scopes temporary pixels to the data the viewer may
// read. Unlike a reusable static image, a placeholder can span ordinary
// edits: every display starts a fresh sandbox with current credentials.
func GalleryPlaceholderID(signer *rendertoken.Signer, a *store.Artifact, viewer int64, anonymous bool) string {
	if anonymous {
		viewer = 0
	}
	scope, _ := json.Marshal([]any{
		"placeholder", a.ID, a.OwnerID, a.ShareStateMode, anonymous,
		a.NetworkAllowlist, a.NetworkUnrestricted,
	})
	return signer.GalleryPreviewID(string(scope), viewer)
}

// The parser consumes declarative shadow roots before the helper can
// inspect the tree. Skip them and scripts that parse new declarative roots.
func supportsGalleryCapture(body string) bool {
	if len(body) > maxWidgetImageBytes || !imageDoctype.MatchString(strings.TrimPrefix(body, "\ufeff")) {
		return false
	}
	lower := strings.ToLower(body)
	return !strings.Contains(lower, "shadowroot") && !strings.Contains(lower, "htmlunsafe")
}

//go:embed widget_preview.js
var widgetPreviewJS string
