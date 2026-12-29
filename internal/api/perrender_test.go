package api

import "regexp"

// Timestamps and render credentials vary on each request.
// Blank those values to compare a grid before and after a filter, for
// instance, or a page against its own htmx fragment.
//
// These lived in agent_preview_test.go, which went with the agent workspace page
// (Exh-xj41). They were never about that page: the stamp is av-6m3e's answer to a
// browser that never re-requests an unchanged iframe src, and the token is
// av-c5aq's render credential, and both are on the artifact page and the gallery
// grid. Moving them here keeps the comparisons that depend on them.
var (
	pictureTimePattern = regexp.MustCompile(`data-picture-time="\d+"`)
	// The stamp trails the token in an href/src attribute, where html/template
	// escapes the separating '&' — so both spellings have to match.
	stampPattern = regexp.MustCompile(`(?:\?|&amp;|&)r=\d+`)
	// A render token is "o=<owner>.e=<exp>.<base64url mac>" (rendertoken), and
	// every part of it moves between renders. The whole parameter value is
	// blanked rather than its fields matched one by one: the claim set grows
	// (av-6axy), and a pattern widened claim by claim would quietly stop
	// matching one day — leaving two live tokens in the compared strings and a
	// test that passes or fails on the clock.
	tokenPattern = regexp.MustCompile(`(\?|&amp;|&)t=[^"'\s&]+`)
)

// stripToken blanks the render token so two URLs compare on everything else.
func stripToken(s string) string { return tokenPattern.ReplaceAllString(s, "${1}t=TOKEN") }

// Keep the login and comparison keys intact while ignoring per-request values.
func normalizePerRender(s string) string {
	s = pictureTimePattern.ReplaceAllString(s, `data-picture-time="TIME"`)
	return stripToken(stampPattern.ReplaceAllString(s, "&r=STAMP"))
}
