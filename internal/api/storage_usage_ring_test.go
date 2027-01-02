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
		`<div class="gallery-usage-ring" role="img"`,
		`data-usage-level="normal"`,
		`stroke-dasharray="25 100"`,
		`>25%</span>`,
		`aria-label="Storage: 250 B of 1,000 B used (25%)"`,
	} {
		assert.Contains(t, page, want)
	}
	assert.NotContains(t, page, `href="/settings#storage"`,
		"a no-login instance has no account storage section to link to")

	// The gallery page ships only the placeholder and its desktop-only trigger;
	// the ring markup arrives from the partial.
	gallery := getPage(t, r, "/")
	assert.Contains(t, gallery, `id="gallery-rail-usage"`)
	assert.Contains(t, gallery, `hx-get="/partials/storage-usage"`)
	assert.Contains(t, gallery, `hx-trigger="intersect, jigsmith:artifacts-changed[window.matchMedia('(min-width: 768px)').matches] from:body"`)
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
	assert.Equal(t, http.StatusOK, w.Code)
	assert.Empty(t, w.Body.String(), "empty 200 clears any ring already on the page")
	assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))

	page := getPage(t, r, "/")
	assert.Contains(t, page, `hx-get="/partials/storage-usage"`,
		"the rail still carries the lazy placeholder; the unlimited answer simply leaves it empty")
}

func TestStorageUsageRingIsOwnerScoped(t *testing.T) {
	in := newTwoOwnerInstance(t)
	in.ro.cfg.Entitlements = enforcing(1000)
	require.NoError(t, in.ro.cfg.Store.SetEntitlement(context.Background(), in.ownerTwo, store.EntitlementPatch{SetStorageLimit: true, StorageLimitBytes: ptr(4096)}))
	for _, fixture := range []struct {
		owner int64
		id    string
		body  string
	}{
		{in.ownerOne, "ring-owner-one-usage", strings.Repeat("a", 250)},
		{in.ownerTwo, "ring-owner-two-usage", strings.Repeat("b", 700)},
	} {
		require.NoError(t, in.ro.putBlob(context.Background(), fixture.id, strings.NewReader(fixture.body)))
		require.NoError(t, in.ro.cfg.Store.PutArtifact(context.Background(), &store.Artifact{
			ID: fixture.id, OwnerID: fixture.owner, Title: fixture.id, SourceBlobID: fixture.id, Tier: store.Tier1,
		}))
	}

	ownerOne := getPartial(t, in.ro, "/partials/storage-usage", sessionCookieFor(t, in.ro.cfg.Store, in.ownerOne, "ring-owner-one"))
	require.Equal(t, http.StatusOK, ownerOne.Code, ownerOne.Body.String())
	assert.Contains(t, ownerOne.Body.String(), "250 B of 1,000 B used (25%)", "owner one resolves their own usage and default ceiling")
	assert.Contains(t, ownerOne.Body.String(), `href="/settings#storage"`)
	assert.NotContains(t, ownerOne.Body.String(), "700 B")

	ownerTwo := getPartial(t, in.ro, "/partials/storage-usage", in.cookieTwo)
	require.Equal(t, http.StatusOK, ownerTwo.Code, ownerTwo.Body.String())
	assert.Contains(t, ownerTwo.Body.String(), "700 B of 4.0 KiB used (17%)", "owner two resolves their own usage and ceiling")
	assert.Contains(t, ownerTwo.Body.String(), `href="/settings#storage"`)
	assert.NotContains(t, ownerTwo.Body.String(), "250 B")
}

func TestStorageUsagePercentUsesExactIntegerArithmetic(t *testing.T) {
	for _, tc := range []struct {
		used, limit int64
		want        int
	}{
		{0, 1000, 0}, {250, 1000, 25}, {290, 1000, 29}, {250, 300, 83},
		{999, 1000, 99}, {100, 100, 100}, {101, 100, 100}, {1, 0, 100},
		{1<<62 - 1, 1 << 62, 99},
	} {
		assert.Equal(t, tc.want, storageUsagePercent(tc.used, tc.limit), "%d of %d", tc.used, tc.limit)
	}
}

func TestStorageUsageRingHidesUsageFromPublicVisitors(t *testing.T) {
	r := newPublicModeRouter(t, PublicMode{Enabled: true, OwnerID: defaultOwnerID})
	r.cfg.Entitlements = enforcing(1000)
	body := "<html>" + strings.Repeat("x", 237) + "</html>"
	w := doJSON(t, r, "POST", "/api/artifacts", map[string]any{
		"title": "Public fixture", "body": body, "network_allowlist": []string{},
	})
	require.Equal(t, http.StatusCreated, w.Code)

	anonymous := getPartial(t, r, "/partials/storage-usage", nil)
	assert.Equal(t, http.StatusOK, anonymous.Code)
	assert.Empty(t, anonymous.Body.String(), "a public visitor must not receive the owner's storage figures")

	req := httptest.NewRequest(http.MethodGet, "/partials/storage-usage", nil)
	req.Header.Set("Authorization", "Bearer secret")
	operator := httptest.NewRecorder()
	r.ServeHTTP(operator, req)
	require.Equal(t, http.StatusOK, operator.Code, operator.Body.String())
	assert.Contains(t, operator.Body.String(), `class="gallery-usage-ring"`)
}
