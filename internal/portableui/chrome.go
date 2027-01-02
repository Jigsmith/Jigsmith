package portableui

import (
	"regexp"

	"github.com/momja/Jigsmith/internal/store"
)

// ChromeColors are the light and dark ground colors used in theme-color metadata.
type ChromeColors struct{ Light, Dark string }

// Chrome returns the browser toolbar colors for the two system appearances.
func Chrome(look string) ChromeColors {
	switch NormalizeLook(look) {
	case store.LookStudio:
		return ChromeColors{"#e9edf4", "#0e131b"}
	case store.LookGrove:
		return ChromeColors{"#e7ecda", "#101812"}
	case store.LookTide:
		return ChromeColors{"#e6eef0", "#0d181c"}
	case store.LookKiln:
		return ChromeColors{"#f5e8d4", "#190f0a"}
	case store.LookIris:
		return ChromeColors{"#e7e4f1", "#131022"}
	case store.LookNightshade:
		return ChromeColors{"#efe9f3", "#282a36"}
	default:
		return ChromeColors{"#f1e9d6", "#14182e"}
	}
}

// Palette is a theme's main colors in one system appearance, for clients that
// draw their own preview of it.
type Palette struct {
	Surface string `json:"surface"`
	Ink     string `json:"ink"`
	Accent  string `json:"accent"`
}

var paletteTokens = regexp.MustCompile(`--ex-(surface|ink|accent):(#[0-9a-f]{6})`)

// Palettes reads a theme's light and dark colors from its stylesheet, which
// declares the light values first.
func Palettes(look string) (light, dark Palette) {
	for _, token := range paletteTokens.FindAllStringSubmatch(LookTokens(look), -1) {
		set := func(l, d *string) {
			if *l == "" {
				*l = token[2]
			} else {
				*d = token[2]
			}
		}
		switch token[1] {
		case "surface":
			set(&light.Surface, &dark.Surface)
		case "ink":
			set(&light.Ink, &dark.Ink)
		case "accent":
			set(&light.Accent, &dark.Accent)
		}
	}
	return light, dark
}
