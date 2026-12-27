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

// Only opt-in glances need the helper. The HTML parser consumes declarative
// shadow roots before the helper can inspect the tree. Keep those documents
// and scripts that parse new declarative roots in their original frame.
func supportsGalleryCapture(body string) bool {
	if len(body) > maxWidgetImageBytes || !strings.Contains(body, "jigsmith:glance-ready") {
		return false
	}
	lower := strings.ToLower(body)
	return !strings.Contains(lower, "shadowroot") && !strings.Contains(lower, "htmlunsafe")
}

//go:embed widget_preview.js
var widgetPreviewJS string
