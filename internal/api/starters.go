package api

import (
	"net/http"

	"github.com/momja/Jigsmith/internal/messages"
)

// Only the stable key travels between the library and New. Editable briefs
// belong to the current tab, just like a description written from scratch.
type artifactStarter struct {
	Key, Title, Brief, Summary string
}

func artifactStarters(locale messages.Locale) []artifactStarter {
	return []artifactStarter{
		{
			Key:     "checklist",
			Title:   messages.Text(locale, "server.api.starters.checklist"),
			Brief:   messages.Text(locale, "server.api.starters.checklistBrief"),
			Summary: messages.Text(locale, "server.api.starters.checklistSummary"),
		},
		{
			Key:     "timer",
			Title:   messages.Text(locale, "server.api.starters.timer"),
			Brief:   messages.Text(locale, "server.api.starters.timerBrief"),
			Summary: messages.Text(locale, "server.api.starters.timerSummary"),
		},
		{
			Key:     "expenses",
			Title:   messages.Text(locale, "server.api.starters.expenses"),
			Brief:   messages.Text(locale, "server.api.starters.expensesBrief"),
			Summary: messages.Text(locale, "server.api.starters.expensesSummary"),
		},
	}
}

// A shared card doesn't mean the viewer has made anything. A blank Starred
// shelf doesn't mean they haven't. Only check ownership when the page itself
// can't tell us, and never interrupt a search, filter or appended page.
func (ro *Router) offerFirstArtifact(r *http.Request, grid *galleryGridData) error {
	if grid.Offset != 0 || grid.Query != "" || len(grid.Filters.Chips) != 0 || publicVisitor(r.Context()) {
		return nil
	}
	for _, card := range grid.Cards {
		if !card.ReadOnly {
			return nil
		}
	}
	if !grid.SearchPage || grid.NextURL != "" {
		owned, err := ro.cfg.Store.HasOwnedArtifacts(r.Context(), ownerIDFromCtx(r.Context()))
		if err != nil || owned {
			return err
		}
	}
	locale := requestLocale(r)
	grid.Starters = artifactStarters(locale)
	grid.Empty = galleryEmptyState{
		Message:     messages.Text(locale, "server.api.searchgallery.welcome"),
		Icon:        "ph-palette",
		ActionURL:   "/new",
		ActionLabel: messages.Text(locale, "server.api.searchgallery.createFirstArtifact"),
	}
	if ro.cfg.Agent != nil {
		grid.Empty.Icon = "ph-sparkle"
		grid.Empty.ActionLabel = messages.Text(locale, "server.api.starters.buildWithAI")
	}
	return nil
}
