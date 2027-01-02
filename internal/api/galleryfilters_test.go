package api

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func seedGalleryFilters(t *testing.T, ro *Router, owner int64) {
	t.Helper()
	ctx := context.Background()
	for i, name := range []string{"Work", "Read later"} {
		require.NoError(t, ro.cfg.Store.CreateTag(ctx, &store.Tag{ID: fmt.Sprintf("tag-%d-%d", owner, i), OwnerID: owner, Name: name, Color: []string{"#2563eb", "#d97706"}[i]}))
	}
}

func TestGalleryFiltersValidationAndPaging(t *testing.T) {
	in := newGrantedInstance(t)
	seedSharedGallery(t, in, 49)
	seedGalleryFilters(t, in.ro, in.ownerOne)
	seedGalleryFilters(t, in.ro, in.ownerTwo)
	ctx := context.Background()
	// Forty-nine carry both tags; the existing grant carries one.
	for i := range 49 {
		id := fmt.Sprintf("shared-%03d", i)
		for j := range 2 {
			require.NoError(t, in.ro.cfg.Store.AddArtifactTag(ctx, in.ownerOne, id, fmt.Sprintf("tag-%d-%d", in.ownerOne, j)))
		}
	}
	require.NoError(t, in.ro.cfg.Store.UpdateArtifact(ctx, in.ownerOne, in.granted, map[string]any{"title": "Shared chart partial filters"}))
	require.NoError(t, in.ro.cfg.Store.AddArtifactTag(ctx, in.ownerOne, in.granted, fmt.Sprintf("tag-%d-0", in.ownerOne)))
	collect := func(filters url.Values) []string {
		t.Helper()
		path := "/search?" + filters.Encode()
		var all []string
		for n := 0; path != ""; n++ {
			require.Less(t, n, 4)
			page := in.get(t, path, in.cookieOne)
			require.Equal(t, http.StatusOK, page.Code, page.Body.String())
			ids, next := galleryCardsAndNext(page.Body.String())
			all = append(all, ids...)
			path = next
		}
		return all
	}
	// Repeated tags are additive.
	tagArtifactIDs := collect(url.Values{"tag": {"Work", "Read later"}})
	assert.Len(t, tagArtifactIDs, 50)
	assert.Contains(t, tagArtifactIDs, in.granted, "an artifact with any selected tag matches")
	params := url.Values{"tag": {"Work", "Read later"}, "q": {"chart"}}
	for _, space := range []struct{ page, fragment string }{{"/search", "/partials/gallery-grid/search"}} {
		path := space.page + "?" + params.Encode()
		var all []string
		for n := 0; path != ""; n++ {
			require.Less(t, n, 4)
			page := in.get(t, path, in.cookieOne)
			require.Equal(t, http.StatusOK, page.Code, page.Body.String())
			ids, next := galleryCardsAndNext(page.Body.String())
			all = append(all, ids...)
			if next != "" {
				parsed, err := url.Parse(next)
				require.NoError(t, err)
				for name, values := range params {
					assert.Equal(t, values, parsed.Query()[name])
				}
			}
			if n == 0 {
				assert.Contains(t, page.Body.String(), "Clear all")
			} else {
				assert.NotContains(t, page.Body.String(), "Active filters")
			}
			path = next
		}
		require.Len(t, all, 50)
		assert.Contains(t, all, in.granted)
		page := in.get(t, space.fragment+"?"+params.Encode()+"&tag=Work", in.cookieOne)
		require.Equal(t, http.StatusOK, page.Code)
		assert.Equal(t, space.page+"?"+params.Encode(), page.Header().Get("HX-Replace-Url"))
	}
	for _, query := range []string{"tag=missing", "tag=", "tag=Work&tag=missing"} {
		for _, path := range []string{"/search", "/partials/gallery-grid/search"} {
			assert.Equal(t, http.StatusBadRequest, in.get(t, path+"?"+query, in.cookieOne).Code, path+"?"+query)
		}
	}
	// Incoming shares expose owners rather than either party's private organization.
	incoming := in.get(t, fmt.Sprintf("/shared?owner=%d&tag=Work", in.ownerOne), in.cookieTwo)
	assert.Equal(t, http.StatusOK, incoming.Code)
	assert.NotContains(t, incoming.Body.String(), ">Owners</h3>")
	assert.NotContains(t, incoming.Body.String(), ">Tags</h3>")
	assert.NotContains(t, incoming.Body.String(), `aria-label="Active filters"`)
}

func TestGalleryFiltersAndEmptyLibrary(t *testing.T) {
	ro := newTestRouter(t)
	original := getPage(t, ro, "/search")
	assert.Contains(t, original, `class="gallery-layout"`)
	assert.NotContains(t, original, "gallery-filter-sheet")
	assert.NotContains(t, original, "data-gallery-filter")
	seedGalleryFilters(t, ro, defaultOwnerID)
	page := getPage(t, ro, "/search")
	assert.Contains(t, page, `class="gallery-layout"`)
	assert.Contains(t, page, `class="gallery-rail"`)
	assert.Contains(t, page, `aria-label="Gallery spaces"`)
	assert.Contains(t, page, "gallery-filter-sheet")
	assert.Contains(t, page, "--tag-color:#2563eb")
	// Bookmarks from when the gallery had a collection filter still open.
	seedGalleryArtifacts(t, ro, 2)
	ids, _ := galleryCardsAndNext(getPage(t, ro, "/search?collection=removed"))
	assert.Len(t, ids, 2)
}

func TestGalleryFilterRetryAndHTMXControls(t *testing.T) {
	ro := newTestRouter(t)
	seedGalleryFilters(t, ro, defaultOwnerID)
	ro.cfg.Store = unavailableGalleryStore{ro.cfg.Store}
	for _, fragment := range []string{"/partials/gallery-grid/search"} {
		path := fragment + "?offset=24&q=chart&tag=Work"
		req := httptest.NewRequest("GET", path, nil)
		page := httptest.NewRecorder()
		ro.ServeHTTP(page, req)
		require.Equal(t, http.StatusInternalServerError, page.Code)
		_, retry := galleryCardsAndNext(page.Body.String())
		assert.Equal(t, path, retry)
	}
	ro.cfg.Store = ro.cfg.Store.(unavailableGalleryStore).Store
	req := httptest.NewRequest("GET", "/partials/gallery-grid/search?tag=Work", nil)
	req.Header.Set("HX-Request", "true")
	page := httptest.NewRecorder()
	ro.ServeHTTP(page, req)
	require.Equal(t, http.StatusOK, page.Code)
	for _, target := range []string{"search-parameters", "rail-filters", "sheet-filters"} {
		assert.Contains(t, page.Body.String(), `hx-swap-oob="innerHTML:#search-gallery-`+target+`"`)
	}
	assert.Equal(t, 1, strings.Count(page.Body.String(), `aria-label="Active filters"`))
}
