package api

import (
	"regexp"
	"testing"

	"github.com/momja/Jigsmith/internal/portableui"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/require"
)

func TestMobileArtifactSettings(t *testing.T) {
	f := newHomeFixture(t)
	owner, stranger := f.pair(f.ownerTwo), f.pair(f.ownerOne)
	path := "/library/" + f.artifactTwo + "/settings"
	db := f.ro.cfg.Store
	require.NoError(t, db.SetLibraryLook(t.Context(), store.OwnerID(f.ownerTwo), store.LookGrove))

	settings := homeJSON[mobileSettings](t, f.call(owner, "GET", path, nil), 200)
	require.Equal(t, "library", settings.Look)
	require.Equal(t, "grove", settings.GalleryLook)
	require.False(t, settings.AgentStatePrivate)
	require.Len(t, settings.Themes, len(store.Looks()))
	hex := regexp.MustCompile("^#[0-9a-f]{6}$")
	for _, theme := range settings.Themes {
		for _, colors := range []portableui.Palette{theme.Light, theme.Dark} {
			require.Regexp(t, hex, colors.Surface, theme.ID)
			require.Regexp(t, hex, colors.Ink, theme.ID)
			require.Regexp(t, hex, colors.Accent, theme.ID)
		}
		require.NotEqual(t, theme.Light, theme.Dark, theme.ID)
	}
	require.Equal(t, "Dusk", settings.Themes[len(settings.Themes)-1].Name)

	settings = homeJSON[mobileSettings](t, f.call(owner, "PATCH", path, map[string]any{"look": "tide"}), 200)
	require.Equal(t, "tide", settings.Look)
	settings = homeJSON[mobileSettings](t, f.call(owner, "PATCH", path, map[string]any{"agent_state_private": true}), 200)
	require.Equal(t, "tide", settings.Look, "each setting is saved on its own")
	require.True(t, settings.AgentStatePrivate)
	settings = homeJSON[mobileSettings](t, f.call(owner, "PATCH", path, map[string]any{"look": "library"}), 200)
	require.Equal(t, "library", settings.Look)

	for _, bad := range []map[string]any{{"look": "midnight"}, {"look": ""}, {"agent_state_private": "yes"}, {"title": "Mine"}} {
		require.Equal(t, 400, f.call(owner, "PATCH", path, bad).Code, bad)
	}
	require.Equal(t, 404, f.call(stranger, "GET", path, nil).Code)
	require.Equal(t, 404, f.call(stranger, "PATCH", path, map[string]any{"agent_state_private": false}).Code)
	require.Equal(t, 403, doWithToken(t, f.ro, "PATCH", mobileRoot+path, owner.Widget.Access, map[string]any{"look": "kiln"}).Code)
	private, err := db.AgentStatePrivate(t.Context(), f.ownerTwo, f.artifactTwo)
	require.NoError(t, err)
	require.True(t, private)
}
