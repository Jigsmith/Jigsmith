package render

import (
	"io"
	"regexp"
	"strings"

	"github.com/tdewolff/parse/v2"
	"github.com/tdewolff/parse/v2/css"
	"golang.org/x/net/html"
)

// A frame propagates the html or body background to the entire viewport.
// An SVG only paints the element box. Accept styles that keep both boxes
// at the dimensions set by widgetBaseCSS. A different layout, an ambiguous
// cascade or document-relative sizing needs the real document instead.
func widgetImageScheme(doc *html.Node, themed bool) (string, bool) {
	styles := imageStyles{themed: themed}
	for n := range doc.Descendants() {
		for _, attr := range n.Attr {
			if rootLength.MatchString(attr.Val) {
				return "", false
			}
			if attr.Key == "media" && !imageMedia.MatchString(attr.Val) {
				return "", false
			}
			if attr.Key == "class" || attr.Key == "id" {
				// Require lowercase names on both sides of the match. Keep
				// document elements out of class and ID selectors altogether.
				if attr.Val != strings.ToLower(attr.Val) || n.Data == "html" || n.Data == "head" || n.Data == "body" {
					return "", false
				}
			}
			if attr.Key == "style" && !styles.accepts(attr.Val, n.Data, false) {
				return "", false
			}
		}
		if n.Type == html.TextNode && n.Parent.Data == "style" && !styles.accepts(n.Data, "", len(n.Parent.Attr) == 0) {
			return "", false
		}
	}
	if styles.scheme == "" {
		return "light", true
	}
	return styles.scheme, true
}

type imageStyles struct {
	scheme string
	themed bool
}

var (
	rootLength       = regexp.MustCompile(`(?i)[0-9.]r(em|ex|cap|ch|ic|lh)\b`)
	nonnegativeStack = regexp.MustCompile(`^(auto|[+]?[0-9]+)$`)
	solidBackground  = regexp.MustCompile(`^(#[0-9A-Fa-f]{3,8}|[A-Za-z]+)$`)
	// SVG images have their own media environment. Resolution, color
	// depth and input capabilities can differ from the original frame.
	// Trust only the gallery's color scheme and fixed card height.
	imageMedia = regexp.MustCompile(`(?i)^\s*\(\s*(prefers-color-scheme\s*:\s*(light|dark)|(min|max)-height\s*:\s*[0-9]+px)\s*\)\s*$`)
)

// CSS parsing is a compatibility check. The response CSP and browser image
// mode enforce isolation even if the browser interprets CSS differently.
func (s *imageStyles) accepts(source, inlineElement string, unconditional bool) bool {
	if !localStyle(source) || rootLength.MatchString(source) || strings.Contains(strings.ToLower(source), ":scope") {
		return false
	}
	selector := inlineElement
	inRule := inlineElement != ""
	canvas := selector == "html" || selector == "body"
	depth := 0
	p := css.NewParser(parse.NewInputString(source), inlineElement != "")
	for {
		grammar, _, data := p.Next()
		switch grammar {
		case css.ErrorGrammar:
			return p.Err() == io.EOF
		case css.CommentGrammar, css.CustomPropertyGrammar:
		case css.BeginAtRuleGrammar:
			if inRule || string(data) != "@media" || !imageMedia.MatchString(cssText(p.Values())) {
				return false
			}
			depth++
		case css.EndAtRuleGrammar:
			depth--
		case css.BeginRulesetGrammar:
			// A nested rule would change the selector that applies to
			// declarations after its closing brace. Keep nesting in a frame.
			if inRule {
				return false
			}
			inRule = true
			selector = cssText(p.Values())
			// :has() can depend on the frame preamble. HTML also matches
			// attributes like lang and dir differently from XHTML.
			if selector != strings.ToLower(selector) || strings.Contains(selector, "[") ||
				strings.Contains(selector, ":has(") || strings.Contains(selector, ":lang(") || strings.Contains(selector, ":dir(") {
				return false
			}
			canvas = mayStyleCanvas(p.Values())
		case css.EndRulesetGrammar:
			inRule = false
		case css.DeclarationGrammar:
			if !inRule {
				return false
			}
			property := string(data)
			if s.themed && canvas && selector != "body" && (property == "font" || property == "font-size") {
				// The vocabulary uses rem units. Inside foreignObject those
				// follow the outer SVG root, not a resized HTML root.
				return false
			}
			// A negative stack level on any descendant can put its text
			// behind the body background in SVG. Expressions can resolve
			// to a negative level too. Leave these layouts in a frame.
			if property == "z-index" {
				if !nonnegativeStack.MatchString(cssText(p.Values())) {
					return false
				}
			} else if property == "color-scheme" {
				// The backing rect needs one unconditional root scheme.
				if !unconditional || depth != 0 || s.scheme != "" || (selector != "html" && selector != ":root") {
					return false
				}
				s.scheme = strings.ToLower(cssText(p.Values()))
				if s.scheme != "light" && s.scheme != "dark" && s.scheme != "light dark" {
					return false
				}
			} else if canvas && !canvasDeclaration(selector, property, cssText(p.Values())) {
				return false
			}
		default:
			return false
		}
	}
}

func cssText(tokens []css.Token) string {
	var text strings.Builder
	for _, token := range tokens {
		text.Write(token.Data)
	}
	return text.String()
}

// Rules rooted in a class, ID or ordinary content element cannot select
// html or body. Treat other selectors conservatively, including universal
// selectors and pseudo-classes.
func mayStyleCanvas(tokens []css.Token) bool {
	first := true
	for _, token := range tokens {
		if first {
			switch token.TokenType {
			case css.IdentToken:
				switch strings.ToLower(string(token.Data)) {
				case "html", "head", "body":
					return true
				}
			case css.HashToken:
			default:
				if string(token.Data) != "." {
					return true
				}
			}
		}
		first = token.TokenType == css.CommaToken
	}
	return false
}

func canvasDeclaration(selector, property, value string) bool {
	switch property {
	case "background":
		// A shorthand can change the painting area (e.g. content-box)
		// as well as the color. Only accept a simple keyword or hex color.
		return solidBackground.MatchString(value)
	case "content":
		// Generated content before the body can move its box off-canvas.
		return value == "none" || value == "normal"
	case "background-color", "color",
		"font", "font-size", "font-family", "font-weight", "font-style", "line-height",
		"letter-spacing", "white-space", "text-align", "text-transform", "-webkit-font-smoothing":
		return true
	case "padding", "padding-inline", "padding-block", "padding-left", "padding-right", "padding-top", "padding-bottom":
		return selector == "body" || value == "0"
	case "height", "width":
		return value == "100%"
	case "margin":
		return value == "0"
	case "box-sizing":
		return value == "border-box"
	case "position":
		return value == "relative" || value == "static"
	case "overflow":
		return value == "hidden"
	case "display":
		// A flex or grid root can shrink its body to the content width.
		if selector == "body" {
			return value == "block" || value == "flex" || value == "grid"
		}
		return (selector == "html" || selector == ":root") && value == "block"
	}
	return false
}

// localStyle has already excluded escapes. Leave quoted text and comments
// alone when mapping the document root to the only child of foreignObject.
// :where(html) adds no specificity, so this still weighs one pseudo-class.
var widgetStyleToken = regexp.MustCompile(`(?is)/\*.*?\*/|"[^"]*"|'[^']*'|:root\b`)

func widgetImageSelectors(css string) string {
	return widgetStyleToken.ReplaceAllStringFunc(css, func(token string) string {
		if strings.EqualFold(token, ":root") {
			return ":where(html):first-child"
		}
		return token
	})
}

// A compatibility check, not the network boundary. Let the frame handle
// resource references (including escaped CSS) under the artifact's policy.
func localStyle(css string) bool {
	css = strings.ToLower(css)
	return !strings.ContainsAny(css, `\`) && !strings.Contains(css, "url(") &&
		!strings.Contains(css, "@import") && !strings.Contains(css, "image-set(")
}
