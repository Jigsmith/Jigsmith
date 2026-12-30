package render

import (
	"bytes"
	"encoding/xml"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"unicode"

	"github.com/go-chi/chi/v5"
	"golang.org/x/net/html"

	"github.com/momja/Jigsmith/internal/portableui"
	"github.com/momja/Jigsmith/internal/rendertoken"
)

// WidgetBlobID labels a fresh, server-generated key when its immutable HTML
// can use an image. This lets another process choose the same preview without
// a blob read or a schema change. Bump the prefix if eligibility changes.
// A hint never substitutes for authorization or conversion at request time.
func WidgetBlobID(id string, body []byte) string {
	if supportsWidgetImage(body) {
		if portableui.SupportsThemes(string(body)) {
			return themedImagePrefix + id
		}
		return widgetImagePrefix + id
	}
	return id
}

const (
	widgetImagePrefix = "widget-image-v10-"
	themedImagePrefix = "widget-themed-image-v10-"
)

func supportsWidgetImage(body []byte) bool {
	if len(body) > maxWidgetImageBytes || bytes.Contains(bytes.ToLower(body), []byte("<script")) {
		return false
	}
	_, ok := widgetImage(body)
	return ok
}

// WidgetImages learns hints for older, unlabelled blobs from ordinary frame
// renders. Listing a gallery never reads a potentially remote blob.
type WidgetImages struct {
	mu     sync.RWMutex
	static map[string]bool // presence means eligible, value means themed
}

// Classify distinguishes self-contained artwork from images that need a
// fresh owner palette when they return to the viewport.
func (images *WidgetImages) Classify(id string) (eligible, themed bool) {
	switch {
	case strings.HasPrefix(id, widgetImagePrefix):
		return true, false
	case strings.HasPrefix(id, themedImagePrefix):
		return true, true
	}
	images.mu.RLock()
	defer images.mu.RUnlock()
	themed, eligible = images.static[id]
	return eligible, themed
}

func (images *WidgetImages) Observe(id string, body []byte) {
	if images == nil {
		return
	}
	if eligible, _ := images.Classify(id); eligible || !supportsWidgetImage(body) {
		return
	}
	themed := portableui.SupportsThemes(string(body))
	images.mu.Lock()
	defer images.mu.Unlock()
	if images.static == nil || len(images.static) >= 4096 {
		images.static = make(map[string]bool)
	}
	images.static[id] = themed
}

// ServeWidgetImage serves only to the app's image element. The browser's
// non-interactive SVG image mode and the response CSP enforce isolation.
// Never send HTML, state, a preamble or a redirect on this route.
func (rd *Renderer) ServeWidgetImage(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
	h.Set("Permissions-Policy", buildPermissionsPolicy(devicePolicy{}))
	h.Set("X-Content-Type-Options", "nosniff")
	if r.Header.Get("Sec-Fetch-Dest") != "image" || r.Referer() != strings.TrimSuffix(rd.cfg.AppOrigin, "/")+"/" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	id := chi.URLParam(r, "artifactID")
	a, viewer, ok := rd.authorizeScope(w, r, id, rendertoken.WidgetImageScope(id))
	if !ok {
		return
	}
	if rd.cfg.ConnectionProtected != nil && !viewer.Anonymous {
		protected, err := rd.cfg.ConnectionProtected(r.Context(), viewer.ViewerID, id, false)
		if err != nil || protected {
			w.WriteHeader(http.StatusForbidden)
			return
		}
	}
	if a.WidgetBlobID == "" {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if id := r.URL.Query().Get("preview"); id != "" && id != GalleryPreviewID(rd.cfg.Tokens, a, viewer.ViewerID, viewer.Anonymous) {
		w.WriteHeader(http.StatusNotAcceptable)
		return
	}
	rc, err := rd.cfg.Blob.Get(r.Context(), a.WidgetBlobID)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	defer rc.Close()
	body, err := io.ReadAll(io.LimitReader(rc, maxWidgetImageBytes+1))
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	image, ok := widgetImageForLook(body, func() string {
		return rd.sourceThemes.Look(r.Context(), rd.cfg.Store, rd.cfg.Blob, a)
	})
	if !ok {
		// A save between listing and loading can change the required sandbox.
		w.WriteHeader(http.StatusNotAcceptable)
		return
	}
	h.Set("Content-Type", "image/svg+xml; charset=utf-8")
	_, _ = w.Write(image)
}

const maxWidgetImageBytes = 64 << 10

// A fragment can use HTML quirks for line boxes, default margins and
// percentage heights. XHTML in an SVG always uses standards mode. Require
// an unambiguous HTML5 doctype before relying on the layout of an image.
var imageDoctype = regexp.MustCompile(`(?i)^\s*<!doctype\s+html\s*>`)

// Convert only self-contained, presentational HTML. A browser renders XHTML
// inside foreignObject at the card's actual width and height. Unsupported
// markup goes through the normal widget document without stripping features.
func widgetImage(body []byte) ([]byte, bool) {
	return widgetImageForLook(body, func() string { return portableui.LookFolio })
}

func widgetImageForLook(body []byte, look func() string) ([]byte, bool) {
	if len(body) > maxWidgetImageBytes {
		return nil, false
	}
	// A browser consumes the leading UTF-8 signature before HTML parsing.
	// Treating it as body text can move head elements ahead of the content.
	body = bytes.TrimPrefix(body, []byte("\uFEFF"))
	if !imageDoctype.Match(body) {
		return nil, false
	}
	doc, err := html.Parse(bytes.NewReader(body))
	if err != nil {
		return nil, false
	}
	css := portableui.WidgetImageStyles(string(body), look)
	scheme, ok := widgetImageScheme(doc, css != "")
	if !ok {
		return nil, false
	}
	var out bytes.Buffer
	out.WriteString(`<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">`)
	// Only the renderer supplies this layer. Do not exempt any author style
	// from the normal SVG checks, even if it claims to be a theme.
	if css != "" {
		// Keep the theme as one XML text section, like the author styles.
		if strings.Contains(css, "]]>") {
			return nil, false
		}
		out.WriteString("<style><![CDATA[")
		out.WriteString(css)
		out.WriteString("]]></style>")
	}
	// A frame whose scheme differs from the gallery gets an opaque canvas.
	// Keep the backing outside the author's markup, backgrounds and stacking
	// contexts. The adaptive scheme always matches the host.
	if scheme != "light dark" {
		out.WriteString(`<style>
:root>rect{fill:light-dark(transparent,Canvas)}
@media(prefers-color-scheme:dark){:root>rect{fill:light-dark(Canvas,transparent)}}
</style><rect width="100%" height="100%" style="color-scheme:` + scheme + `"/>`)
	}
	out.WriteString(`<foreignObject width="100%" height="100%">`)
	for n := doc.FirstChild; n != nil; n = n.NextSibling {
		if !writeImageNode(&out, n) {
			return nil, false
		}
	}
	out.WriteString(`</foreignObject></svg>`)
	return out.Bytes(), true
}

// Match widgetHealthScript's textContent.trim() check after HTML entities
// have been decoded. JavaScript trims U+FEFF and preserves U+0085.
func widgetTextContent(r rune) bool {
	return r == '\u0085' || (r != '\uFEFF' && !unicode.IsSpace(r))
}

func writeImageNode(out *bytes.Buffer, n *html.Node) bool {
	switch n.Type {
	case html.CommentNode, html.DoctypeNode:
		return true
	case html.TextNode:
		text := n.Data
		if n.Parent.Data == "style" {
			if strings.Contains(text, "]]>") {
				return false
			}
			// The author's root is html. In particular, selectors for inline
			// icons must never hide or resize the enclosing SVG image.
			// Keep a stylesheet in one XML text section. Escaping each
			// newline and quote separately slows the image decoder.
			// The outer SVG's last child is always the foreignObject.
			// Firefox can miss its mixed-case tag name in an XHTML style.
			out.WriteString("<![CDATA[@scope (:root > :last-child) {")
			out.WriteString(widgetImageSelectors(text))
			out.WriteString("}]]>")
			return true
		}
		return xml.EscapeText(out, []byte(text)) == nil
	case html.ElementNode:
	default:
		return false
	}

	switch n.Data {
	case "meta":
		// Preserve supported document metadata. Other meta elements
		// need the original HTML renderer.
		if len(n.Attr) != 1 || n.Attr[0].Namespace != "" || n.Attr[0].Key != "charset" || !strings.EqualFold(n.Attr[0].Val, "utf-8") {
			return false
		}
		out.WriteString(`<meta charset="` + n.Attr[0].Val + `"/>`)
		return true
	case "body":
		drawn := false
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			if c.Type == html.ElementNode || (c.Type == html.TextNode && strings.ContainsFunc(c.Data, widgetTextContent)) {
				drawn = true
				break
			}
		}
		if !drawn {
			return false
		}
	case "html", "head", "title", "style", "div", "span", "p", "b", "strong", "i", "em", "small", "br",
		"main", "section", "header", "footer", "article", "h1", "h2", "h3", "h4", "h5", "h6",
		"ul", "ol", "li", "dl", "dt", "dd", "time", "code", "pre", "sup", "sub", "label",
		"svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan":
	default:
		return false
	}

	out.WriteString("<" + n.Data)
	switch n.Data {
	case "html":
		out.WriteString(` xmlns="http://www.w3.org/1999/xhtml"`)
	case "svg":
		out.WriteString(` xmlns="http://www.w3.org/2000/svg"`)
	}
	for _, attr := range n.Attr {
		if attr.Namespace != "" {
			return false
		}
		switch attr.Key {
		case "xmlns":
			if n.Data != "svg" || attr.Val != "http://www.w3.org/2000/svg" {
				return false
			}
			continue
		case "fill", "stroke":
			if !localStyle(attr.Val) {
				return false
			}
		case "style", "class", "id", "lang", "dir", "role", "aria-label", "aria-hidden", "title", "media",
			"viewBox", "preserveAspectRatio", "width", "height", "transform", "d", "points",
			"x", "y", "x1", "x2", "y1", "y2", "cx", "cy", "r", "rx", "ry", "opacity",
			"stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "fill-rule":
		default:
			return false
		}
		out.WriteString(" " + attr.Key + `="`)
		if xml.EscapeText(out, []byte(attr.Val)) != nil {
			return false
		}
		out.WriteByte('"')
	}
	out.WriteByte('>')
	if n.Data == "head" {
		out.WriteString(widgetBaseCSS)
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if !writeImageNode(out, c) {
			return false
		}
	}
	out.WriteString("</" + n.Data + ">")
	return true
}
