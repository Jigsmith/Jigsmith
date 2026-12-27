package render

import (
	_ "embed"
	"encoding/json"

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

//go:embed widget_preview.js
var widgetPreviewJS string
