package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func getPartial(t *testing.T, r *Router, path string, cookie *http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if cookie != nil {
		req.AddCookie(cookie)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

func TestStorageUsageRingPartial(t *testing.T) {
	r := newTestRouter(t)
	r.cfg.Entitlements = enforcing(1000)
	body := "<html>" + strings.Repeat("x", 237) + "</html>"
	w := doJSON(t, r, "POST", "/api/artifacts", map[string]any{
		"title": "Ring fixture", "body": body, "network_allowlist": []string{},
	})
	require.Equal(t, http.StatusCreated, w.Code)
	require.Equal(t, int64(len(body)), storageUsed(t, r))

	ring := getPartial(t, r, "/partials/storage-usage", nil)
	require.Equal(t, http.StatusOK, ring.Code, ring.Body.String())
	assert.Equal(t, "text/html; charset=utf-8", ring.Header().Get("Content-Type"))
	assert.Equal(t, "no-store", ring.Header().Get("Cache-Control"))
	page := ring.Body.String()
	for _, want := range []string{
		`class="gallery-usage-ring"`,
		`href="/settings#storage"`,
		`data-usage-level="normal"`,
		`stroke-dasharray="25 100"`,
		`>25%</span>`,
		`aria-label="Storage: 250 B of 1,000 B used (25%)"`,
	} {
		assert.Contains(t, page, want)
	}

	// The gallery page ships only the placeholder and its desktop-only trigger;
	// the ring markup arrives from the partial.
	gallery := getPage(t, r, "/")
	assert.Contains(t, gallery, `id="gallery-rail-usage"`)
	assert.Contains(t, gallery, `hx-get="/partials/storage-usage"`)
	assert.Contains(t, gallery, `hx-trigger="load[window.matchMedia('(min-width: 768px)').matches]"`)
	assert.NotContains(t, gallery, `class="gallery-usage-ring"`)

	// At 80% the ring takes the high state; over the limit reads full while
	// the label still states the actual bytes.
	r.cfg.Entitlements.DefaultStorageBytes = 300
	high := getPartial(t, r, "/partials/storage-usage", nil).Body.String()
	assert.Contains(t, high, `data-usage-level="high"`)
	assert.Contains(t, high, `stroke-dasharray="83 100"`)
	assert.Contains(t, high, `aria-label="Storage: 250 B of 300 B used (83%)"`)

	r.cfg.Entitlements.DefaultStorageBytes = 100
	full := getPartial(t, r, "/partials/storage-usage", nil).Body.String()
	assert.Contains(t, full, `data-usage-level="full"`)
	assert.Contains(t, full, `stroke-dasharray="100 100"`)
	assert.Contains(t, full, `aria-label="Storage: 250 B of 100 B used (100%)"`)
}

func TestStorageUsageRingIsUnlimitedWhenNoCeilingIsEnforced(t *testing.T) {
	r := newTestRouter(t)
	createTestArtifact(t, r, "Stored without a ceiling")

	w := getPartial(t, r, "/partials/storage-usage", nil)
	assert.Equal(t, http.StatusNoContent, w.Code)
	assert.Empty(t, w.Body.String())
	assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))

	page := getPage(t, r, "/")
	assert.Contains(t, page, `hx-get="/partials/storage-usage"`,
		"the rail still carries the lazy placeholder; the unlimited answer simply leaves it empty")
}

func TestStorageUsageRingIsOwnerScoped(t *testing.T) {
	in := newTwoOwnerInstance(t)
	in.ro.cfg.Entitlements = enforcing(1000)
	require.NoError(t, in.ro.cfg.Store.SetEntitlement(context.Background(), in.ownerTwo, store.EntitlementPatch{SetStorageLimit: true, StorageLimitBytes: ptr(4096)}))

	ownerOne := getPartial(t, in.ro, "/partials/storage-usage", sessionCookieFor(t, in.ro.cfg.Store, in.ownerOne, "ring-owner-one"))
	require.Equal(t, http.StatusOK, ownerOne.Code, ownerOne.Body.String())
	assert.Contains(t, ownerOne.Body.String(), "1,000 B", "owner one resolves their own default ceiling")

	ownerTwo := getPartial(t, in.ro, "/partials/storage-usage", in.cookieTwo)
	require.Equal(t, http.StatusOK, ownerTwo.Code, ownerTwo.Body.String())
	assert.Contains(t, ownerTwo.Body.String(), "4.0 KiB", "owner two resolves their own ceiling")
	assert.NotContains(t, ownerTwo.Body.String(), "1,000 B")
}
