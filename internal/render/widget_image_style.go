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
func widgetImageScheme(doc *html.Node) (string, bool) {
	styles := imageStyles{
		viewportHeight: viewportHeightSelectors(doc),
		margins:        make(map[string]bool),
		inlineMargins:  make(map[*html.Node]bool),
	}
	for n := range doc.Descendants() {
		for _, attr := range n.Attr {
			if rootLength.MatchString(attr.Val) {
				return "", false
			}
			if attr.Key == "class" || attr.Key == "id" {
				// HTML fragments can match classes and IDs case-insensitively.
				// Require lowercase names on both sides of the match. Keep
				// document elements out of class and ID selectors altogether.
				if attr.Val != strings.ToLower(attr.Val) || n.Data == "html" || n.Data == "head" || n.Data == "body" {
					return "", false
				}
			}
			if attr.Key == "style" && !styles.accepts(attr.Val, n, false) {
				return "", false
			}
		}
		if n.Type == html.TextNode && n.Parent.Data == "style" && !styles.accepts(n.Data, nil, len(n.Parent.Attr) == 0) {
			return "", false
		}
	}
	if !styles.preservesMargins(doc) {
		return "", false
	}
	if styles.scheme == "" {
		return "light", true
	}
	return styles.scheme, true
}

type imageStyles struct {
	scheme         string
	viewportHeight map[string]bool
	margins        map[string]bool
	inlineMargins  map[*html.Node]bool
}

var (
	rootLength       = regexp.MustCompile(`(?i)[0-9.]r(em|ex|cap|ch|ic|lh)\b`)
	nonnegativeStack = regexp.MustCompile(`^(auto|[+]?[0-9]+)$`)
	solidBackground  = regexp.MustCompile(`^(#[0-9A-Fa-f]{3,8}|[A-Za-z]+)$`)
	simpleClassName  = regexp.MustCompile(`^[a-z_][a-z0-9_-]*$`)
	hashlessColor    = regexp.MustCompile(`(?i)^[0-9a-f]{3}([0-9a-f]{3})?$`)
	simpleMargin     = regexp.MustCompile(`^(0|auto|-?([0-9]*\.)?[0-9]+(px|em|%))$`)
)

// HTML quirks mode can discard a paragraph's default top margin. In the
// image that same margin can push the next value entirely below the card.
// Require a standards doctype or an explicit margin for every affected
// element. Only rely on unconditional rules with simple selectors.
func (s *imageStyles) preservesMargins(doc *html.Node) bool {
	for n := range doc.Descendants() {
		if n.Type == html.DoctypeNode && n.Data == "html" && len(n.Attr) == 0 {
			return true
		}
		if n.Type != html.ElementNode {
			continue
		}
		switch n.Data {
		case "p", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "ol", "ul", "dl":
			if !s.hasMargin(n) {
				return false
			}
		}
	}
	return true
}

func (s *imageStyles) hasMargin(n *html.Node) bool {
	if s.inlineMargins[n] || s.margins["*"] || s.margins[n.Data] {
		return true
	}
	for _, attr := range n.Attr {
		if attr.Key == "id" && simpleClassName.MatchString(attr.Val) && s.margins["#"+attr.Val] {
			return true
		}
		if attr.Key == "class" {
			for name := range strings.FieldsFuncSeq(attr.Val, htmlSpace) {
				if simpleClassName.MatchString(name) && s.margins["."+name] {
					return true
				}
			}
		}
	}
	return false
}

// Non-breaking spaces belong to class names, not the separator set.
func htmlSpace(r rune) bool { return strings.ContainsRune(" \t\r\n\f", r) }

func explicitMargin(value string) bool {
	fields := strings.FieldsFunc(value, htmlSpace)
	if len(fields) == 0 || len(fields) > 4 {
		return false
	}
	for _, field := range fields {
		if !simpleMargin.MatchString(field) {
			return false
		}
	}
	return true
}

// A fragment can resolve a percentage height through an auto-height parent
// in HTML quirks mode. XHTML stops at that parent. Only trust the host's
// full-height canvas and classes used exclusively on direct body children.
func viewportHeightSelectors(doc *html.Node) map[string]bool {
	selectors := map[string]bool{"html": true, ":root": true, "body": true, "html,body": true, "body,html": true}
	for n := range doc.Descendants() {
		for _, attr := range n.Attr {
			if attr.Key != "class" {
				continue
			}
			for name := range strings.FieldsFuncSeq(attr.Val, htmlSpace) {
				if simpleClassName.MatchString(name) {
					selector := "." + name
					direct, seen := selectors[selector]
					selectors[selector] = n.Parent.Data == "body" && (!seen || direct)
				}
			}
		}
	}
	return selectors
}

// A successful image decode cannot tell the gallery whether quirks-only
// colors or lengths were dropped. Keep ambiguous values in the document.
func (s *imageStyles) needsHTMLLayout(selector, property string, values []css.Token) bool {
	switch property {
	case "background", "background-color", "color":
		return len(values) > 0 && hashlessColor.Match(values[0].Data)
	case "height", "min-height", "max-height", "block-size", "min-block-size", "max-block-size":
		if !s.viewportHeight[selector] {
			for _, value := range values {
				if value.TokenType == css.PercentageToken || value.TokenType == css.FunctionToken {
					return true
				}
			}
		}
	case "width", "min-width", "max-width", "top", "right", "bottom", "left", "font-size",
		"margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
		"padding", "padding-top", "padding-right", "padding-bottom", "padding-left":
	default:
		return false
	}
	for _, value := range values {
		if value.TokenType == css.NumberToken && string(value.Data) != "0" {
			return true
		}
	}
	return false
}

// CSS parsing is a compatibility check. The response CSP and browser image
// mode enforce isolation even if the browser interprets CSS differently.
func (s *imageStyles) accepts(source string, inline *html.Node, unconditional bool) bool {
	if !localStyle(source) || rootLength.MatchString(source) || strings.Contains(strings.ToLower(source), ":scope") {
		return false
	}
	selector := ""
	inRule := inline != nil
	if inRule {
		selector = inline.Data
	}
	canvas := selector == "html" || selector == "body"
	depth := 0
	p := css.NewParser(parse.NewInputString(source), inRule)
	for {
		grammar, _, data := p.Next()
		switch grammar {
		case css.ErrorGrammar:
			return p.Err() == io.EOF
		case css.CommentGrammar, css.CustomPropertyGrammar:
		case css.BeginAtRuleGrammar:
			if inRule || (string(data) != "@media" && string(data) != "@supports") {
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
			// Relational selectors can depend on the frame preamble,
			// including the scripts we intentionally omit from images.
			if selector != strings.ToLower(selector) || strings.Contains(selector, ":has(") {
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
			if s.needsHTMLLayout(selector, property, p.Values()) {
				return false
			}
			// The cascade can return to the browser's default margins
			// even after an explicit reset.
			if (property == "all" || strings.HasPrefix(property, "margin")) &&
				strings.HasPrefix(strings.ToLower(cssText(p.Values())), "revert") {
				return false
			}
			if property == "margin" && explicitMargin(cssText(p.Values())) {
				if inline != nil {
					s.inlineMargins[inline] = true
				} else if unconditional && depth == 0 {
					s.margins[selector] = true
				}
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
