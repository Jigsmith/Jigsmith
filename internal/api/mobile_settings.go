package api

import (
	"cmp"
	"context"
	"net/http"

	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/messages"
	"github.com/momja/Jigsmith/internal/portableui"
	"github.com/momja/Jigsmith/internal/store"
)

// mobileSettings is what an owner can change about an artifact from the app.
// It also carries everything the app draws a theme picker from, so the app
// holds no theme list of its own.
type mobileSettings struct {
	// Look is agent.ThemeLibrary or a theme ID, as on the theme card.
	Look              string        `json:"look"`
	GalleryLook       string        `json:"gallery_look"`
	SupportsThemes    bool          `json:"supports_themes"`
	Themes            []mobileTheme `json:"themes"`
	AgentStatePrivate bool          `json:"agent_state_private"`
}

type mobileTheme struct {
	ID    string             `json:"id"`
	Name  string             `json:"name"`
	Light portableui.Palette `json:"light"`
	Dark  portableui.Palette `json:"dark"`
}

func (ro *Router) sendMobileSettings(w http.ResponseWriter, r *http.Request) {
	ctx, owner := r.Context(), ownerIDFromCtx(r.Context())
	artifact := ro.mobileArtifact(w, r)
	if artifact == nil {
		return
	}
	gallery, err := ro.cfg.Store.GetLibraryLook(ctx, store.OwnerID(owner))
	if err != nil {
		mobileError(w, r, err)
		return
	}
	private, err := ro.cfg.Store.AgentStatePrivate(ctx, owner, artifact.ID)
	if err != nil {
		mobileError(w, r, err)
		return
	}
	settings := mobileSettings{
		Look:              cmp.Or(artifact.Look, agent.ThemeLibrary),
		GalleryLook:       store.ResolveLook("", gallery),
		SupportsThemes:    ro.sourceThemes.Supports(ctx, ro.cfg.Blob, artifact.SourceBlobID),
		AgentStatePrivate: private,
	}
	for _, choice := range themeChoices(requestLocale(r)) {
		light, dark := portableui.Palettes(choice.ID)
		settings.Themes = append(settings.Themes, mobileTheme{ID: choice.ID, Name: choice.Name, Light: light, Dark: dark})
	}
	writeJSON(w, http.StatusOK, settings)
}

// patchMobileSettings saves what the person changed and answers with the
// settings now in force. Only the foreground app's credential reaches it, so
// an agent cannot clear the privacy it is held to.
func (ro *Router) patchMobileSettings(w http.ResponseWriter, r *http.Request) {
	narrowBody(w, r, 1024)
	var in struct {
		Look              *string `json:"look"`
		AgentStatePrivate *bool   `json:"agent_state_private"`
	}
	if !decodeStrictJSON(w, r, &in) {
		return
	}
	updates := map[string]any{}
	if in.Look != nil {
		if !agent.ValidThemeLook(*in.Look) {
			writeError(w, http.StatusBadRequest, messages.Text(requestLocale(r), "server.api.artifacts.lookUnsupported"))
			return
		}
		updates["look"] = storedLook(*in.Look)
	}
	if in.AgentStatePrivate != nil {
		updates["agent_state_private"] = *in.AgentStatePrivate
	}
	artifact := ro.mobileArtifact(w, r)
	if artifact == nil {
		return
	}
	if len(updates) > 0 {
		if err := ro.saveArtifactSettings(r.Context(), artifact.OwnerID, artifact.ID, updates); err != nil {
			mobileError(w, r, err)
			return
		}
	}
	ro.sendMobileSettings(w, r)
}

// mobileArtifact returns the caller's own artifact named in the route, writing
// the refusal when there is none.
func (ro *Router) mobileArtifact(w http.ResponseWriter, r *http.Request) *store.Artifact {
	artifact, err := ro.cfg.Store.GetArtifact(r.Context(), ownerIDFromCtx(r.Context()), urlParamID(r, "artifactID"))
	if err == nil && artifact == nil {
		err = store.ErrNotFound
	}
	if err != nil {
		mobileError(w, r, err)
		return nil
	}
	return artifact
}

func (ro *Router) saveArtifactSettings(ctx context.Context, owner int64, id string, updates map[string]any) error {
	_, privacy := updates["agent_state_private"]
	if privacy && ro.cfg.Agent != nil {
		defer ro.cfg.Agent.PauseDiagnostics(id)()
	}
	if err := ro.cfg.Store.UpdateArtifact(ctx, owner, id, updates); err != nil {
		return err
	}
	if privacy {
		ro.announceStatePrivate(owner, id)
	}
	return nil
}
