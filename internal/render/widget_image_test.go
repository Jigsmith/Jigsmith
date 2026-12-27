package render

import (
	"encoding/xml"
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestWidgetBlobImageHint(t *testing.T) {
	const id = "dafe021b-1745-4d98-853b-11c3f75c64c1"
	var images WidgetImages
	key := WidgetBlobID(id, []byte("<!doctype html><p>Balance</p>"))
	assert.True(t, images.Eligible(key))
	assert.True(t, strings.HasSuffix(key, id))
	assert.False(t, images.Eligible("widget-image-v1-"+id))
	assert.False(t, images.Eligible("widget-image-v2-"+id))
	assert.False(t, images.Eligible("widget-image-v3-"+id))
	assert.False(t, images.Eligible("widget-image-v4-"+id))
	assert.False(t, images.Eligible("widget-image-v5-"+id))
	assert.False(t, images.Eligible(id))
	assert.Equal(t, id, WidgetBlobID(id, []byte("<script>void 0</script>")))
	assert.Equal(t, id, WidgetBlobID(id, []byte("<!doctype html><p class='Value'>Balance</p>")))
	assert.Equal(t, id, WidgetBlobID(id, []byte("<p>Balance</p>")))
}

func TestWidgetImage(t *testing.T) {
	sample, err := os.ReadFile("../../dev/samples/mortgage-calculator/widget.html")
	require.NoError(t, err)
	image, ok := widgetImage(sample)
	require.True(t, ok)
	require.NoError(t, xml.Unmarshal(image, new(struct{})))
	assert.Contains(t, string(image), `<html xmlns="http://www.w3.org/1999/xhtml">`)
	assert.Contains(t, string(image), `viewBox="0 0 32 32"`)
	assert.Contains(t, string(image), "Payment, amortization &amp; total interest")
	assert.Contains(t, string(image), widgetBaseCSS)
	assert.Contains(t, string(image), "<![CDATA[@scope (:root > :last-child)")
	assert.Equal(t, `:where(html):first-child{--label:":root"}/* :root */`,
		widgetImageSelectors(`:ROOT{--label:":root"}/* :root */`))

	// Preserve the author's supported metadata in the generated tree.
	withCharset, ok := widgetImage([]byte(`<meta charset="UTF-8">Balance`))
	require.True(t, ok)
	assert.Contains(t, string(withCharset), `<meta charset="UTF-8"`)
	require.NoError(t, xml.Unmarshal(withCharset, new(struct{})))

	// A UTF-8 byte-order mark is consumed before HTML parsing. Passing it
	// through would place the style in the body ahead of its first child.
	const firstChild = "<style>span{display:none}span:first-child{display:block}</style><span>Balance</span>"
	plain, ok := widgetImage([]byte(firstChild))
	require.True(t, ok)
	withBOM, ok := widgetImage([]byte("\uFEFF" + firstChild))
	require.True(t, ok)
	assert.Equal(t, string(plain), string(withBOM))

	for _, body := range []string{
		"<body>\u0085</body>", "<body>\uFEFF Balance</body>",
		"<style>body{background:#222;color:white}</style>Balance",
		`<style>.tile{height:100%}</style><section class="tile">Balance</section>`,
		"<style>body{display:flex}.value{position:relative;z-index:2}</style><span class='value'>Balance</span>",
		"<!doctype html><p>Spent</p><div>$1,240</div>",
		"<style>p{margin:0}</style><p>Spent</p><div>$1,240</div>",
		"<style>*{margin:0}</style><h2>Spent</h2><p>$1,240</p>",
		`<style>#label{margin:0}.amount{margin:5px 0 0}</style><h2 id="label">Spent</h2><p class="amount">$1,240</p>`,
		`<p style="margin:0">Spent</p><div>$1,240</div>`,
	} {
		_, ok := widgetImage([]byte(body))
		assert.True(t, ok, "%s", body)
	}

	for _, body := range []string{
		"", "  ", "\uFEFF", "<!-- empty -->", "<style>p{color:red}</style>",
		"<body>&#xFEFF;</body>", "<body> \u2003\uFEFF\n\u00a0</body>",
		`<meta charset="utf-8" name="description">Balance`,
		`<meta charset="utf-16">Balance`,
		`<p>Spent</p><div>$1,240</div>`,
		`<h2>Spent</h2><div>$1,240</div>`,
		`<p style="margin:0">Spent</p><p>$1,240</p>`,
		`<style>@media(print){p{margin:0}}</style><p>Spent</p>`,
		`<style media="print">p{margin:0}</style><p>Spent</p>`,
		`<style>p{margin:bogus}</style><p>Spent</p>`,
		`<style>.label{margin:0}</style><p>Spent</p>`,
		`<style>.label{margin:0}</style><p class="other&nbsp;label">Spent</p>`,
		`<style>p{margin:0;margin-top:revert}</style><p>Spent</p>`,
		`<style>p{margin:0}#value{all:revert}</style><p id="value">Spent</p>`,
		`<style>section p{margin:0}</style><p>Spent</p>`,
		`<style>html:has(script) .value{color:black}body{color:white}</style><span class="value">Balance</span>`,
		`<style>html:has(meta[charset]) body{color:black}</style>Balance`,
		"<script>void 0</script>", "<p onclick='void 0'>value</p>", "<img src='icon.png'>",
		"<p style='background:URL(icon.png)'>image</p>", "<style>@import 'style.css'</style>text",
		`<style>p::before{content:"]]>"}</style><p>Note</p>`,
		"<style>html{font-size:10px}body{font-size:2rem}</style>Balance",
		`<style>span{display:none}.value{display:block}</style><span class="Value">42</span>`,
		`<style>span{display:none}.Value{display:block}</style><span class="value">42</span>`,
		`<style>span{display:none}#balance{display:block}</style><span id="Balance">42</span>`,
		`<style>span{display:none}body SPAN{display:block}</style><span>42</span>`,
		`<section><div style="height:100%;position:relative;overflow:hidden"><span style="position:absolute;top:40px">Balance $1,240</span></div></section>`,
		`<style>.tile{height:100%}</style><section><div class="tile">Nested</div></section>`,
		`<style>.tile{height:100%}</style><div class="tile"><div class="tile">Nested</div></div>`,
		`<style>.tile{height:100%}</style><section><div class="tile">Nested</div></section><div class="tile">Direct</div>`,
		`<style>.tile{height:calc(100% - 1px)}</style><section><div class="tile">Nested</div></section>`,
		`<style>.tile{--h:100%;block-size:var(--h)}</style><section><div class="tile">Nested</div></section>`,
		`<style>body{background:#222;color:fff}</style>Balance`,
		`<style>span{font-size:40}</style><span>Balance</span>`,
		`<span style="top:10;position:absolute">Balance</span>`,
		"<style>body{height:auto;background:#222;color:white}</style>Balance",
		"<style>html{display:flex}body{background:#222;color:white}</style>Balance",
		"<style>:root{display:grid}</style>Balance",
		"<style>body{.value{position:absolute;top:40px}height:auto;background:#222;color:white}</style>Balance",
		"<style>body{& .value{color:white}height:auto}</style>Balance",
		"<style>body{@media(screen){height:auto}}</style>Balance",
		"<style>body{background:#222 content-box;color:white}</style>Balance",
		"<style>html::before{content:'title'}</style>Balance",
		"<style>*{display:block}</style>Balance",
		"<style>body{background:#222;color:white}.value{position:relative;z-index:-1}</style>Balance",
		"<style>span{z-index:var(--layer)}</style>Balance",
		"<span style='z-index:calc(0 - 1)'>Balance</span>",
		"<style>body{display:none}:scope>body{display:block}</style>Balance",
		"<style>:SCOPE>body{color:red}</style>Balance",
		"<style>div,body{width:40%}</style><div>Balance</div>",
		"<style>@media(screen){body{margin:20px}}</style>Balance",
		"<style>body{height:var(--size)}</style>Balance",
		"<style>html{padding:5px}</style>Balance",
		"<style>.card{height:auto}</style><body class=card>Balance</body>",
		"<body style='height:auto;background:#222'>Balance</body>",
		"<style>@scope(body){p{color:white}}</style><p>Balance</p>",
		"<div style='line-height:1.25rlh'>value</div>", "<svg width='3rem'></svg>",
		"<style>html{color-scheme:var(--theme)}</style>value", "<html style='color-scheme:dark'>value</html>",
		"<style>@media(print){:root{color-scheme:dark}}</style>value",
		"<style media='print'>html{color-scheme:dark}</style>value",
		"<style>:root{color-scheme:dark}html{color-scheme:light}</style>value",
		"<svg><use href='#shape'/></svg>", "<meta http-equiv='refresh' content='1'>text",
		`<div class="jigsmith-ui-v1">Themed</div>`, "<canvas></canvas>", "<iframe></iframe>", "<form></form>", strings.Repeat("a", maxWidgetImageBytes+1),
	} {
		_, ok := widgetImage([]byte(body))
		assert.False(t, ok, "%.80s", body)
	}
}
