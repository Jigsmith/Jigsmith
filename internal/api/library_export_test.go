package api

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/momja/Jigsmith/internal/agentscope"
	"github.com/momja/Jigsmith/internal/auth"
	"github.com/momja/Jigsmith/internal/blob"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// unzipLibrary opens a finished download and returns its files by name.
func unzipLibrary(t *testing.T, body []byte) (libraryManifest, map[string]string) {
	t.Helper()
	archive, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	require.NoError(t, err)
	files := make(map[string]string)
	for _, file := range archive.File {
		require.True(t, fs.ValidPath(file.Name), file.Name)
		require.NotContains(t, files, file.Name)
		rc, err := file.Open()
		require.NoError(t, err)
		content, err := io.ReadAll(rc)
		require.NoError(t, err)
		files[file.Name] = string(content)
	}
	var manifest libraryManifest
	require.NoError(t, json.Unmarshal([]byte(files["manifest.json"]), &manifest))
	return manifest, files
}

func downloadLibrary(t *testing.T, ro *Router, c *http.Cookie) (libraryManifest, map[string]string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, libraryExportPath, nil)
	if c != nil {
		req.AddCookie(c)
	}
	w := httptest.NewRecorder()
	ro.ServeHTTP(w, req)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.Equal(t, "application/zip", w.Header().Get("Content-Type"))
	require.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	require.Contains(t, w.Header().Get("Content-Disposition"), "attachment; filename=jigsmith-gallery-")
	return unzipLibrary(t, w.Body.Bytes())
}

func artifactManifestIn(t *testing.T, files map[string]string, folder string) artifactManifest {
	t.Helper()
	var m artifactManifest
	require.NoError(t, json.Unmarshal([]byte(files[folder+"/manifest.json"]), &m))
	return m
}

func TestLibraryExportHoldsEverythingAnArtifactIsMadeOf(t *testing.T) {
	r := newTestRouter(t)
	ctx := t.Context()
	id := createArtifact(t, r, map[string]any{"title": "Trip planner", "body": "<p>placeholder</p>"})
	assets, bodies := seedExportAssets(t, r, id)

	source := `<!doctype html><html><head><title>Trip</title></head><body><img src="http://render.test/a/` + id + `/assets/asset-one"></body></html>`
	widget, home := "<p>glance</p>", `{"layout":"home"}`
	sourceBlob, widgetBlob, homeBlob := "trip-source", "trip-widget", "trip-home"
	for name, body := range map[string]string{sourceBlob: source, widgetBlob: widget, homeBlob: home} {
		require.NoError(t, r.cfg.Blob.Put(ctx, name, strings.NewReader(body)))
	}
	_, err := r.cfg.Store.CommitVersion(ctx, defaultOwnerID, id, store.VersionChange{
		BodyBlobID: &sourceBlob, WidgetBlobID: &widgetBlob, Home: &store.HomeContent{BlobID: homeBlob, SourceID: sourceBlob}})
	require.NoError(t, err)
	state := map[string]string{"note": "a \"quoted\" <b>note</b>", "città": "東京"}
	for k, v := range state {
		require.NoError(t, r.cfg.Store.SetState(ctx, store.OwnerID(defaultOwnerID), id, store.ViewerID(defaultOwnerID), k, v))
	}
	tag := &store.Tag{ID: "tag-1", OwnerID: defaultOwnerID, Name: "travel", Color: "#123456"}
	require.NoError(t, r.cfg.Store.CreateTag(ctx, tag))
	require.NoError(t, r.cfg.Store.AddArtifactTag(ctx, defaultOwnerID, id, tag.ID))

	manifest, files := downloadLibrary(t, r, nil)
	assert.Equal(t, "jigsmith.library", manifest.Format)
	assert.Equal(t, 1, manifest.Version)
	assert.Zero(t, manifest.MissingCount)
	require.Len(t, manifest.Artifacts, 1)
	entry := manifest.Artifacts[0]
	assert.Equal(t, id, entry.ID)
	assert.Equal(t, "Trip planner", entry.Title)
	assert.True(t, strings.HasPrefix(entry.Path, "Trip-planner-"), entry.Path)
	assert.Contains(t, files["README.txt"], "Your saved data may be private")

	in := func(name string) string { return files[entry.Path+"/"+name] }
	assert.Equal(t, source, in("source.html"))
	assert.Equal(t, widget, in("widget-source.html"))
	assert.Equal(t, home, in("home-widget.json"))
	var savedState map[string]string
	require.NoError(t, json.Unmarshal([]byte(in("state.json")), &savedState))
	assert.Equal(t, state, savedState)

	m := artifactManifestIn(t, files, entry.Path)
	assert.Equal(t, "jigsmith.artifact", m.Format)
	assert.Equal(t, "Trip planner", m.Artifact.Title)
	assert.Equal(t, []exportedTag{{Name: "travel", Color: "#123456"}}, m.Artifact.Tags)
	assert.False(t, m.Artifact.CreatedAt.IsZero())
	assert.False(t, m.Artifact.UpdatedAt.IsZero())
	assert.Equal(t, []exportedPage{{ID: "main", Path: "index.html", SourcePath: "source.html"}}, m.Pages)
	assert.Empty(t, m.Missing)
	require.Len(t, m.Assets, 2)
	for i, asset := range m.Assets {
		assert.Equal(t, assets[i].SourceURL, asset.SourceURL)
		assert.Equal(t, string(bodies[i]), in(asset.Path))
	}

	// The standalone page embeds its assets and reaches back for nothing.
	assert.Contains(t, in("index.html"), "data:application/wasm;base64,")
	assertSelfContained(t, in("index.html"), id)

	// Every file is named by a manifest, or is one.
	assert.Len(t, files, 2+6+len(assets))
}

// A refetch replaces an artifact's assets and leaves its widget alone, so the
// widget can go on naming an asset only an earlier version lists.
func TestLibraryExportIncludesEarlierAssetsStillInUse(t *testing.T) {
	r := newTestRouter(t)
	ctx := t.Context()
	id := createTestArtifact(t, r, "Refetched")
	seedExportAssets(t, r, id)
	widgetBlob := "refetched-widget"
	require.NoError(t, r.cfg.Blob.Put(ctx, widgetBlob, strings.NewReader(`<img src="http://render.test/a/`+id+`/assets/asset-one">`)))
	_, err := r.cfg.Store.CommitVersion(ctx, defaultOwnerID, id, store.VersionChange{WidgetBlobID: &widgetBlob})
	require.NoError(t, err)
	_, err = r.cfg.Store.ReplaceArtifactAssets(ctx, defaultOwnerID, id, "next", nil)
	require.NoError(t, err)

	manifest, files := downloadLibrary(t, r, nil)
	m := artifactManifestIn(t, files, manifest.Artifacts[0].Path)
	require.Len(t, m.Assets, 1, "asset-two is no longer named by anything")
	assert.Equal(t, "asset-one", m.Assets[0].ID)
	assert.Equal(t, "http://render.test/a/"+id+"/assets/asset-one", m.Assets[0].SourceURL)
}

func TestLibraryExportHoldsOnlyTheOwnersLibrary(t *testing.T) {
	in := newTwoOwnerInstance(t)
	ctx := t.Context()
	st := in.ro.cfg.Store

	// Owner two shares an artifact with owner one, who saves data of their own
	// in it, and is given one of owner one's.
	_, err := st.CreateGrant(ctx, in.ownerTwo, in.artifactTwo, in.ownerOne)
	require.NoError(t, err)
	require.NoError(t, st.SetStateAsViewer(ctx, store.ViewerID(in.ownerOne), in.artifactTwo, "note", "RecipientPrivateNote"))
	_, err = st.CreateGrant(ctx, in.ownerOne, in.artifactOne, in.ownerTwo)
	require.NoError(t, err)
	link, err := st.CreateAnonymousLink(ctx, in.ownerTwo, in.artifactTwo)
	require.NoError(t, err)
	// Things an account holds that must never leave in a file.
	require.NoError(t, st.SetAgentKey(ctx, &store.AgentKey{OwnerID: in.ownerTwo, Provider: "anthropic", KeyCiphertext: "SealedProviderKey"}))
	_, err = st.CreateAgentGrant(ctx, in.ownerTwo, "GrantLabelMarker", "", "GrantTokenDigest")
	require.NoError(t, err)

	manifest, files := downloadLibrary(t, in.ro, in.cookieTwo)
	require.Len(t, manifest.Artifacts, 1)
	assert.Equal(t, in.artifactTwo, manifest.Artifacts[0].ID)
	folder := manifest.Artifacts[0].Path
	assert.Contains(t, files[folder+"/source.html"], ownerTwoBody+" (edited)")
	assert.JSONEq(t, `{"note":"`+ownerTwoState+`"}`, files[folder+"/state.json"])

	secrets := []string{
		ownerOneTitle, ownerOneBody, ownerOneState, in.artifactOne, "RecipientPrivateNote",
		link.ID, "SealedProviderKey", "GrantLabelMarker", "GrantTokenDigest", in.cookieTwo.Value,
		"one@example.test", "two@example.test", "a conversation", "Read account balances",
	}
	for name, content := range files {
		for _, secret := range secrets {
			assert.NotContains(t, content, secret, name)
			assert.NotContains(t, name, secret)
		}
	}
}

// liveAgentToken returns the token of a working library grant.
func liveAgentToken(t *testing.T, ro *Router) string {
	t.Helper()
	token, digest, err := agentscope.NewPersistedToken()
	require.NoError(t, err)
	_, err = ro.cfg.Store.CreateAgentGrant(t.Context(), defaultOwnerID, "Agent", "", digest)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, doWithToken(t, ro, http.MethodGet, "/api/artifacts", token, nil).Code)
	return token
}

func TestLibraryExportNeedsThePersonNotAToken(t *testing.T) {
	get := func(ro *Router, token string, c *http.Cookie) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, libraryExportPath, nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if c != nil {
			req.AddCookie(c)
		}
		w := httptest.NewRecorder()
		ro.ServeHTTP(w, req)
		return w
	}
	refused := func(t *testing.T, w *httptest.ResponseRecorder) {
		t.Helper()
		assert.NotEqual(t, http.StatusOK, w.Code)
		assert.NotEqual(t, "application/zip", w.Header().Get("Content-Type"))
	}

	t.Run("with a login", func(t *testing.T) {
		in := newTwoOwnerInstance(t)
		grant := liveAgentToken(t, in.ro)
		for name, token := range map[string]string{
			"none": "", "service": in.ro.cfg.AuthToken, "library agent": grant,
			"Pi agent": "exagent_anything", "mobile": store.MobileTokenPrefix + "app_anything", "unknown": "nonsense",
		} {
			t.Run(name, func(t *testing.T) { refused(t, get(in.ro, token, nil)) })
		}
		w := get(in.ro, "", nil)
		assert.Equal(t, http.StatusFound, w.Code)
		assert.Equal(t, "/auth/login?next=%2Fsettings%2Fgallery.zip", w.Header().Get("Location"))
		assert.Equal(t, http.StatusOK, get(in.ro, "", in.cookieTwo).Code)
	})

	t.Run("without a login", func(t *testing.T) {
		ro := newTestRouter(t)
		grant := liveAgentToken(t, ro)
		for _, token := range []string{grant, "exagent_anything", store.MobileTokenPrefix + "app_anything", "nonsense"} {
			refused(t, get(ro, token, nil))
		}
		assert.Equal(t, http.StatusOK, get(ro, "", nil).Code, "the operator's own Settings page links here")
		assert.Equal(t, http.StatusOK, get(ro, ro.cfg.AuthToken, nil).Code)

		ro.cfg.Public.Enabled = true
		ro.cfg.Public.OwnerID = defaultOwnerID
		assert.Equal(t, http.StatusUnauthorized, get(ro, "", nil).Code, "a public visitor is not the operator")
	})
}

func TestLibraryExportFolderNames(t *testing.T) {
	const id = "3f2a91bc-1111-2222-3333-444455556666"
	for title, want := range map[string]string{
		"Trip planner":             "Trip-planner-3f2a91bc",
		"../../etc/passwd":         "etc-passwd-3f2a91bc",
		`..\..\windows\system32`:   "windows-system32-3f2a91bc",
		"/abs":                     "abs-3f2a91bc",
		"CON":                      "CON-3f2a91bc",
		"a\x00b\nc:d*e?":           "a-b-c-d-e-3f2a91bc",
		"\u202Egnp.exe":            "gnp-exe-3f2a91bc",
		"買い物リスト":                   "買い物リスト-3f2a91bc",
		"":                         "artifact-3f2a91bc",
		"🎉...":                     "artifact-3f2a91bc",
		strings.Repeat("長", 10000): strings.Repeat("長", 60) + "-3f2a91bc",
	} {
		got := folderName(title, id, nil)
		assert.Equal(t, want, got)
		assert.LessOrEqual(t, len(got), 255)
	}
	// Two names that differ only in case are one folder on macOS and Windows.
	assert.Equal(t, "Notes-3f2a91bc-3", folderName("Notes", id, map[string]bool{"notes-3f2a91bc": true, "notes-3f2a91bc-2": true}))
	assert.True(t, fs.ValidPath(folderName("x", "../..", nil)))
}

func TestLibraryExportKeepsHostileAndRepeatedTitlesApart(t *testing.T) {
	r := newTestRouter(t)
	titles := []string{"Notes", "Notes", "notes", "../../../tmp/evil", "..", "C:\\evil"}
	for _, title := range titles {
		createArtifact(t, r, map[string]any{"title": title, "body": "<p>" + title + "</p>"})
	}
	manifest, files := downloadLibrary(t, r, nil)
	require.Len(t, manifest.Artifacts, len(titles))
	folders := map[string]bool{}
	for _, a := range manifest.Artifacts {
		folders[strings.ToLower(a.Path)] = true
		assert.Equal(t, "<p>"+a.Title+"</p>", files[a.Path+"/source.html"])
	}
	assert.Len(t, folders, len(titles))
	for name := range files {
		assert.NotContains(t, name, "..")
		assert.NotContains(t, name, `\`)
		assert.Equal(t, path.Clean(name), name)
	}
}

func TestLibraryExportListsFilesThatAreGone(t *testing.T) {
	r := newTestRouter(t)
	ctx := t.Context()
	broken := createTestArtifact(t, r, "Broken")
	assets, bodies := seedExportAssets(t, r, broken)
	whole := createTestArtifact(t, r, "Whole")
	require.NoError(t, r.cfg.Blob.Delete(ctx, assets[0].BlobID))

	manifest, files := downloadLibrary(t, r, nil)
	assert.Equal(t, 2, manifest.MissingCount)
	byID := map[string]libraryArtifact{}
	for _, a := range manifest.Artifacts {
		byID[a.ID] = a
	}
	assert.Zero(t, byID[whole].MissingCount)
	folder := byID[broken].Path
	m := artifactManifestIn(t, files, folder)
	assert.Equal(t, []missingFile{
		{Path: assetArchivePath(assets[0]), Reason: missingNotStored},
		{Path: "index.html", Reason: missingNotStored},
	}, m.Missing)
	require.Len(t, m.Assets, 1)
	assert.Equal(t, string(bodies[1]), files[folder+"/"+m.Assets[0].Path])
	assert.Empty(t, m.Pages[0].Path)
	assert.NotContains(t, files, folder+"/index.html")
	assert.Contains(t, files, folder+"/source.html")

	// Losing the source itself still leaves the saved data and the rest.
	a, err := r.cfg.Store.GetArtifact(ctx, defaultOwnerID, whole)
	require.NoError(t, err)
	require.NoError(t, r.cfg.Blob.Delete(ctx, a.SourceBlobID))
	manifest, files = downloadLibrary(t, r, nil)
	assert.Equal(t, 4, manifest.MissingCount)
	for _, a := range manifest.Artifacts {
		assert.Contains(t, files, a.Path+"/state.json")
	}
}

// Assets are embedded once per reference, so a small source can describe a page
// far larger than what the artifact stores.
func TestLibraryExportDoesNotBuildAnEnormousPage(t *testing.T) {
	r := newTestRouter(t)
	id := createTestArtifact(t, r, "Repeats")
	payload := make([]byte, 1<<20)
	blobID := store.AssetBlobID(defaultOwnerID, payload)
	require.NoError(t, r.cfg.Blob.Put(t.Context(), blobID, bytes.NewReader(payload)))
	_, err := r.cfg.Store.ReplaceArtifactAssets(t.Context(), defaultOwnerID, id, "g", []store.ArtifactAsset{
		{ID: "big", BlobID: blobID, SourceURL: "https://example.test/big.png", ContentType: "image/png", SizeBytes: int64(len(payload))}})
	require.NoError(t, err)
	source := "repeats-source"
	require.NoError(t, r.cfg.Blob.Put(t.Context(), source, strings.NewReader(strings.Repeat(`<img src="http://render.test/a/`+id+`/assets/big">`, 1000))))
	_, err = r.cfg.Store.CommitVersion(t.Context(), defaultOwnerID, id, store.VersionChange{BodyBlobID: &source})
	require.NoError(t, err)

	manifest, files := downloadLibrary(t, r, nil)
	m := artifactManifestIn(t, files, manifest.Artifacts[0].Path)
	assert.Equal(t, []missingFile{{Path: "index.html", Reason: missingTooLarge}}, m.Missing)
	assert.Len(t, m.Assets, 1)
}

// hookedBlobs runs before each read and may fail it.
type hookedBlobs struct {
	blob.Store
	before func(id string) error
}

func (b hookedBlobs) Get(ctx context.Context, id string) (io.ReadCloser, error) {
	if err := b.before(id); err != nil {
		return nil, err
	}
	return b.Store.Get(ctx, id)
}

// An edit can retire the files an export is about to read. The new version is
// what the owner has now, so that is what they get, whole.
func TestLibraryExportRereadsAnArtifactEditedMeanwhile(t *testing.T) {
	r := newTestRouter(t)
	ctx := t.Context()
	id := createTestArtifact(t, r, "Edited")
	first, err := r.cfg.Store.GetArtifact(ctx, defaultOwnerID, id)
	require.NoError(t, err)
	blobs := r.cfg.Blob
	r.cfg.Blob = hookedBlobs{blobs, func(blobID string) error {
		if blobID != first.SourceBlobID {
			return nil
		}
		next := "edited-source"
		require.NoError(t, blobs.Put(ctx, next, strings.NewReader("<p>second</p>")))
		require.NoError(t, r.cfg.Store.SetState(ctx, store.OwnerID(defaultOwnerID), id, store.ViewerID(defaultOwnerID), "v", "second"))
		_, err := r.cfg.Store.CommitVersion(ctx, defaultOwnerID, id, store.VersionChange{BodyBlobID: &next})
		require.NoError(t, err)
		return fs.ErrNotExist
	}}
	manifest, files := downloadLibrary(t, r, nil)
	require.Len(t, manifest.Artifacts, 1)
	assert.Zero(t, manifest.MissingCount)
	folder := manifest.Artifacts[0].Path
	assert.Equal(t, "<p>second</p>", files[folder+"/source.html"])
	assert.JSONEq(t, `{"v":"second"}`, files[folder+"/state.json"])
}

func TestLibraryExportLeavesOutAnArtifactDeletedMeanwhile(t *testing.T) {
	r := newTestRouter(t)
	ctx := t.Context()
	kept := createTestArtifact(t, r, "Kept")
	gone := createTestArtifact(t, r, "Gone")
	a, err := r.cfg.Store.GetArtifact(ctx, defaultOwnerID, gone)
	require.NoError(t, err)
	r.cfg.Blob = hookedBlobs{r.cfg.Blob, func(blobID string) error {
		if blobID != a.SourceBlobID {
			return nil
		}
		_, err := r.cfg.Store.DeleteArtifact(ctx, defaultOwnerID, gone)
		require.NoError(t, err)
		return fs.ErrNotExist
	}}
	manifest, files := downloadLibrary(t, r, nil)
	require.Len(t, manifest.Artifacts, 1)
	assert.Equal(t, kept, manifest.Artifacts[0].ID)
	assert.Len(t, files, 2+4)
}

func exportServer(t *testing.T, ro *Router) *httptest.Server {
	t.Helper()
	srv := httptest.NewUnstartedServer(ro)
	srv.Config = NewServer("", ro)
	srv.Start()
	t.Cleanup(srv.Close)
	return srv
}

// The headers promised a file before the failure was known. What arrives must
// fail as a download and must not open as an archive.
func TestLibraryExportThatFailsMidwayIsVisiblyBroken(t *testing.T) {
	r := newTestRouter(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	for _, title := range []string{"One", "Two", "Three"} {
		createArtifact(t, r, map[string]any{"title": title, "body": "<p>" + title + "</p>"})
	}
	var reads atomic.Int32
	blobs := r.cfg.Blob
	r.cfg.Blob = hookedBlobs{blobs, func(string) error {
		if reads.Add(1) == 3 {
			return errors.New("storage is unreachable")
		}
		return nil
	}}
	srv := exportServer(t, r)
	res, err := http.Get(srv.URL + libraryExportPath)
	require.NoError(t, err)
	defer res.Body.Close()
	require.Equal(t, http.StatusOK, res.StatusCode)
	body, err := io.ReadAll(res.Body)
	require.ErrorIs(t, err, io.ErrUnexpectedEOF)
	require.NotEmpty(t, body)
	_, err = zip.NewReader(bytes.NewReader(body), int64(len(body)))
	require.ErrorIs(t, err, zip.ErrFormat)
	left, err := filepath.Glob(filepath.Join(temp, "jigsmith-library-*"))
	require.NoError(t, err)
	assert.Empty(t, left)

	// The failed download holds nothing back from the next one.
	r.cfg.Blob = blobs
	res, err = http.Get(srv.URL + libraryExportPath)
	require.NoError(t, err)
	defer res.Body.Close()
	body, err = io.ReadAll(res.Body)
	require.NoError(t, err)
	manifest, _ := unzipLibrary(t, body)
	assert.Len(t, manifest.Artifacts, 3)
}

func TestLibraryExportRunsOnceAtATimePerAccount(t *testing.T) {
	in := newTwoOwnerInstance(t)
	reading, resume := make(chan struct{}), make(chan struct{})
	var once atomic.Bool
	in.ro.cfg.Blob = hookedBlobs{in.ro.cfg.Blob, func(id string) error {
		if strings.HasPrefix(id, in.artifactTwo) && once.CompareAndSwap(false, true) {
			close(reading)
			<-resume
		}
		return nil
	}}
	done := make(chan *httptest.ResponseRecorder)
	go func() { done <- in.get(t, libraryExportPath, in.cookieTwo) }()
	<-reading

	w := in.get(t, libraryExportPath, in.cookieTwo)
	assert.Equal(t, http.StatusTooManyRequests, w.Code)
	assert.Contains(t, w.Body.String(), "already being downloaded")
	assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	other := sessionCookieFor(t, in.ro.cfg.Store, in.ownerOne, "session-owner-one")
	assert.Equal(t, http.StatusOK, in.get(t, libraryExportPath, other).Code)

	close(resume)
	assert.Equal(t, http.StatusOK, (<-done).Code)
	assert.Equal(t, http.StatusOK, in.get(t, libraryExportPath, in.cookieTwo).Code)
}

// The library here is several times larger than what the download may hold.
func TestLibraryExportStreamsALargeLibrary(t *testing.T) {
	r := newTestRouter(t)
	const count, size = 12, 4 << 20
	noise := make([]byte, size)
	random := rand.New(rand.NewSource(1))
	for range count {
		_, _ = random.Read(noise)
		id := createTestArtifact(t, r, "Large")
		blobID := store.AssetBlobID(defaultOwnerID, noise)
		require.NoError(t, r.cfg.Blob.Put(t.Context(), blobID, bytes.NewReader(noise)))
		_, err := r.cfg.Store.ReplaceArtifactAssets(t.Context(), defaultOwnerID, id, "g", []store.ArtifactAsset{
			{ID: "asset-" + id, BlobID: blobID, SourceURL: "https://example.test/noise.bin", ContentType: "application/octet-stream", SizeBytes: size}})
		require.NoError(t, err)
	}
	srv := exportServer(t, r)
	runtime.GC()
	var before, now runtime.MemStats
	runtime.ReadMemStats(&before)

	res, err := http.Get(srv.URL + libraryExportPath)
	require.NoError(t, err)
	defer res.Body.Close()
	var total int64
	var peak uint64
	for {
		n, err := io.CopyN(io.Discard, res.Body, size)
		total += n
		// Collect first: what matters is what the export keeps, not garbage.
		runtime.GC()
		runtime.ReadMemStats(&now)
		peak = max(peak, now.HeapAlloc)
		if errors.Is(err, io.EOF) {
			break
		}
		require.NoError(t, err)
	}
	assert.Greater(t, total, int64(count*size))
	assert.Less(t, int64(peak)-int64(before.HeapAlloc), int64(40<<20))
}

// A deadline left on the connection would cut off whatever is asked for next.
func TestStallGuardLiftsItsDeadlineWhenFinished(t *testing.T) {
	w := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
	out := &stallGuardedWriter{w: w, control: http.NewResponseController(w)}
	_, err := out.Write([]byte("x"))
	require.NoError(t, err)
	assert.WithinDuration(t, time.Now().Add(libraryStallTimeout), w.deadline, time.Minute)
	out.finish()
	assert.True(t, w.deadline.IsZero())
}

type deadlineRecorder struct {
	*httptest.ResponseRecorder
	deadline time.Time
}

func (w *deadlineRecorder) SetWriteDeadline(at time.Time) error { w.deadline = at; return nil }

// The deadline only helps if the writers wrapped around a real connection let
// it through.
func TestStallDeadlineReachesTheConnection(t *testing.T) {
	r := newTestRouter(t)
	var err error
	r.Get("/deadline-probe", func(w http.ResponseWriter, _ *http.Request) {
		err = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(time.Minute))
	})
	res, getErr := http.Get(exportServer(t, r).URL + "/deadline-probe")
	require.NoError(t, getErr)
	res.Body.Close()
	require.NoError(t, err)
}

func TestSettingsOffersTheLibraryDownload(t *testing.T) {
	in := newProfileInstance(t, "download", "download@example.test")
	page := in.page(t)
	assert.Contains(t, page, `href="/settings/gallery.zip"`)
	assert.Contains(t, page, "Saved data may be private")
	danger := page[strings.Index(page, "card-danger"):]
	pointer := strings.Index(danger, `href="#download"`)
	require.Positive(t, pointer)
	assert.Less(t, pointer, strings.Index(danger, `id="delete-account"`), "the pointer comes before the button")

	ro, _ := newLoginTestRouter(t, nil, (*auth.Credential)(nil))
	w := httptest.NewRecorder()
	ro.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/settings", nil))
	assert.Contains(t, w.Body.String(), `href="/settings/gallery.zip"`)
}
