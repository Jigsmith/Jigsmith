package api

import (
	"cmp"
	"context"
	"errors"
	"net/http"

	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/messages"
	"github.com/momja/Jigsmith/internal/store"
)

// themeCard is what a pending theme card shows about the artifact it changes.
type themeCard struct {
	// Look is the current choice: agent.ThemeLibrary or a canonical look.
	Look           string
	LibraryLook    string
	SupportsThemes bool
}

func (ro *Router) themeCard(ctx context.Context, s *agent.Session) (*themeCard, error) {
	artifact, err := ro.cfg.Store.GetArtifact(ctx, s.OwnerID, s.ArtifactID())
	if err != nil {
		return nil, err
	}
	if artifact == nil { // deleted while the card was open
		return nil, store.ErrNotFound
	}
	library, err := ro.cfg.Store.GetLibraryLook(ctx, store.OwnerID(s.OwnerID))
	if err != nil {
		return nil, err
	}
	return &themeCard{
		Look:           cmp.Or(artifact.Look, agent.ThemeLibrary),
		LibraryLook:    store.ResolveLook("", library),
		SupportsThemes: ro.sourceThemes.Supports(ctx, ro.cfg.Blob, artifact.SourceBlobID),
	}, nil
}

// saveThemeChoice owns the theme card's write: one transaction records the
// artifact's theme and the conversation's History outcome.
func (ro *Router) saveThemeChoice(ctx context.Context, ownerID store.OwnerID, artifactID, sessionID, title, look, choices string) error {
	return ro.cfg.Store.SetArtifactLookAndThemeChoices(ctx, ownerID, artifactID, sessionID, title, storedLook(look), choices)
}

// storedLook is how an artifact keeps a theme choice: following the gallery is
// having no theme of its own.
func storedLook(choice string) string {
	if choice == agent.ThemeLibrary {
		return ""
	}
	return choice
}

// agentThemeAction applies the person's theme choice to the session's artifact.
// The browser supplies only the chosen look and the reviewed revision; the
// theme list itself stays server-rendered.
func (ro *Router) agentThemeAction(w http.ResponseWriter, r *http.Request, s *agent.Session, interaction agent.Interaction) {
	if principalFromCtx(r.Context()).Kind == PrincipalAgentGrant {
		writeError(w, http.StatusBadRequest, messages.Text(requestLocale(r), "server.api.artifacts.lookSetByOwner"))
		return
	}
	if !ro.fromAppPage(r) {
		writeError(w, http.StatusForbidden, messages.Text(requestLocale(r), "server.api.agentTheme.setInJigsmith"))
		return
	}
	var req themeAction
	if decodeStrictJSON(w, r, &req) {
		ro.applyThemeAction(w, r, s, interaction.ID, req)
	}
}

// themeAction is what a client sends from a theme card. Look is set only when
// the person chose one.
type themeAction struct {
	Revision uint64 `json:"revision"`
	Action   string `json:"action"`
	Look     string `json:"look"`
}

// applyThemeAction settles a theme card for either client. The caller has
// checked that the request comes from the owner's own Jigsmith.
func (ro *Router) applyThemeAction(w http.ResponseWriter, r *http.Request, s *agent.Session, id string, req themeAction) {
	invalid := func() {
		writeError(w, http.StatusBadRequest, messages.Text(requestLocale(r), "server.api.agentquestions.interactionInvalid"))
	}
	switch req.Action {
	case "choose":
		if !agent.ValidThemeLook(req.Look) {
			writeError(w, http.StatusBadRequest, messages.Text(requestLocale(r), "server.api.artifacts.lookUnsupported"))
			return
		}
		err := s.ResolveInteraction(r.Context(), id, req.Revision, agent.InteractionTheme,
			func(context.Context, agent.Interaction) (agent.InteractionCompletion, error) {
				// The session commits the artifact's theme and history record in one
				// store transaction before marking the decision committed.
				return agent.ThemeCompletion(req.Look, ro.saveThemeChoice)
			})
		if writeInteractionResult(w, r, err) {
			return
		}
		if errors.Is(err, store.ErrInvalidLook) {
			writeError(w, http.StatusBadRequest, messages.Text(requestLocale(r), "server.api.artifacts.lookUnsupported"))
			return
		}
		writeArtifactError(w, r, "choose theme", err)
	case "cancel":
		if req.Look != "" {
			invalid()
			return
		}
		err := s.ResolveInteraction(r.Context(), id, req.Revision, agent.InteractionTheme,
			func(context.Context, agent.Interaction) (agent.InteractionCompletion, error) {
				return agent.ThemeCancelledCompletion(), nil
			})
		if !writeInteractionResult(w, r, err) {
			writeArtifactError(w, r, "cancel theme", err)
		}
	case "reconcile":
		if req.Look != "" {
			invalid()
			return
		}
		// Let RedeliverInteraction distinguish a duplicate from a stale or
		// closed waiter, so another tab's completion answers 409 rather than
		// leaving this tab's obsolete Continue control enabled.
		err := s.RedeliverInteraction(r.Context(), id, req.Revision, agent.InteractionTheme,
			func(_ context.Context, current agent.Interaction) (agent.InteractionCompletion, error) {
				if current.Theme == nil {
					return agent.InteractionCompletion{}, agent.ErrInvalidInteractionAction
				}
				return agent.ThemeCompletion(current.Theme.Look, ro.saveThemeChoice)
			})
		if !writeInteractionResult(w, r, err) {
			writeArtifactError(w, r, "redeliver theme", err)
		}
	default:
		invalid()
	}
}
