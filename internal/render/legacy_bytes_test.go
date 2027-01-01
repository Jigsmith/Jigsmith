package render

import (
	"crypto/sha256"
	"fmt"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

// Goldens were measured by substituting serveDoc verbatim from 99452599,
// before running this fixture, and re-measured when every render gained the
// window.jigsmith.ai stand-in and the document channels (Exh-zue3). The random
// public link and the channel derived from the fixture's signing key are normalized.
// The artifact and version goldens were re-measured again when framed renders
// gained the artifact bar script (Exh-i8q4); widget and share bytes did not move.
// The artifact golden moved once more when the picker gained Modify's mark
// query bridge (Exh-64uv), and again when that bridge learned to carry a bounded
// picture of the mark's main element (Exh-xj41). The mark bridge is spliced into
// the picker only on the owner's own artifact render, so the other documents are
// unchanged by it.
//
// The three documents that carry the picker — the owner's artifact, a version
// view and a shared artifact — moved once more when the picker's frozen-style
// clone and the mark picture's were merged into one function (Exh-xj41): the
// shared walk lives in the picker, so every document with the picker has it.
// The widget and the shared widget are unframed and carry no picker, which is
// why their bytes are exactly where they were.
//
// All five moved once more when the stand-in's available() gained images:
// false (Exh-v81w), and nothing else.
//
// The artifact and version goldens moved again when the bar script learned to
// drop scroll movement its own resize caused (Exh-zhq4). The widget and share
// documents carry no bar script, so they stayed put.
//
// All five include the storage shim and changed when it began discarding
// snapshots overtaken by local writes (Exh-0179). All five also include the
// original-value check added for simultaneous widget and web edits (Exh-y6or).
//
// Only the live artifact gained a preview version acknowledgement (Exh-tj3z).
//
// All five moved when the message catalogs replaced the embedded JavaScript
// string literals with their JSON-encoded forms (mct-r71q), and the
// geolocation callback error became one whole message. Nothing else changed.
//
// Only the shared artifact changed when its link preview began calling the
// shared item an artifact (Exh-62nw).
//
// The phone scroll reporter changed only the artifact and version (Exh-vv0w).
//
// Only the artifact moved when the mark bridge learned to choose what a ring
// fits best (Exh-0n8d).
//
// All five moved when the storage shim began naming its document on every
// write, on its resync reply and to the host when asked, and telling the host
// when a document starts (Exh-3qkq), and nothing else.
//
// Only the owner's live artifact gained preview diagnostics (Exh-nyjz).
// Its new listener uses the same viewer channel as the existing bridge
// and discounts only the edits before an inline failure.
//
// All five moved when Exhibit became Jigsmith and every render gained the
// window.exhibit alias (Exh-i55c). The three with an icon link also got the new
// icon, and the two with the bar script learned to accept its old names.
// Before that shipped, all five moved once more when the alias's available()
// began rejecting under the old error name, and the two with the bar script
// when it began preferring its new meta name.
//
// Only artifact and version carry the bar script that ignores typing (Exh-tmsl).
//
// The hash covers the headers too. All but the version moved when connect-src
// began naming the WebSocket form of each approved site (Exh-w5sk). The version
// fixture approves no site, and no document's body changed.
var artifactChannelPattern = regexp.MustCompile(`var ARTIFACT_CHANNEL = "([^"]+)";`)

func TestLegacyDocumentBytes(t *testing.T) {
	rd, _, link, _ := newShareWidgetFixture(t)
	private := httptest.NewRecorder()
	rd.ServeArtifact(private, renderRequest("/a/abc", "abc", 1))
	vr, _ := newVersionedRenderer(t)
	cases := map[string]*httptest.ResponseRecorder{
		"artifact-and-direct-open": private,
		"widget":                   serveWidget(t, rd, "abc"),
		"share-widget":             serveShareWidgetRaw(t, rd, link),
		"share":                    serveShare(t, rd, link),
		"version":                  serveVersion(vr, "abc", 1, versionToken("abc", 1, 1)),
	}
	want := map[string]string{
		"artifact-and-direct-open": "81a74fa1461966b4936ce3699410163c3db3479c4e842dde1cb10787c927a664",
		"widget":                   "225b0a464f9e138f88ecfa3629006c674cbf3a478a378ecd321187f6f2819028",
		"share-widget":             "f9c08d726d49a9ccb94ef3c3bfa6fea404355fc0f5626fd8fb1cc9ababe48019",
		"share":                    "cd10481a9336c8b6979dca6ff0fbda89747d156d251eb55d286f7fca4432f6bb",
		"version":                  "9a47275690abff7eb793efaa97f1d6d7492fb8da9120e609652250893c1a3ff6",
	}
	for name, response := range cases {
		body := response.Body.String()
		if match := artifactChannelPattern.FindStringSubmatch(body); match != nil {
			body = strings.ReplaceAll(body, match[1], "CHANNEL")
		}
		bytes := strings.ReplaceAll(body, link, "PUBLIC-LINK") + "\n" + fmt.Sprint(response.Header())
		got := fmt.Sprintf("%x", sha256.Sum256([]byte(bytes)))
		assert.Equal(t, want[name], got, name)
	}
}
