package api

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"regexp"
	"strings"
	"time"

	"github.com/momja/Jigsmith/internal/store"
)

const (
	artifactManifestFormat  = "jigsmith.artifact"
	artifactManifestVersion = 1

	// standaloneHTMLLimit bounds the one file that is built in memory. Assets
	// are embedded once per reference, so a small source can ask for far more
	// than the artifact stores.
	standaloneHTMLLimit = 192 << 20

	missingNotStored = "not_stored"
	missingTooLarge  = "too_large"
)

// artifactManifest describes one artifact's folder. Paths are relative to it,
// and name only files that are present; Missing lists the rest.
type artifactManifest struct {
	Format       string           `json:"format"`
	Version      int              `json:"version"`
	ArtifactID   string           `json:"artifact_id"`
	RenderOrigin string           `json:"render_origin"`
	Artifact     artifactMetadata `json:"artifact"`
	EntryPage    string           `json:"entry_page"`
	Pages        []exportedPage   `json:"pages"`
	Widget       *exportedPage    `json:"widget,omitempty"`
	HomeWidget   string           `json:"home_widget_path,omitempty"`
	StatePath    string           `json:"state_path"`
	Assets       []exportedAsset  `json:"assets"`
	Missing      []missingFile    `json:"missing"`
}

type artifactMetadata struct {
	Title     string        `json:"title"`
	SourceURL string        `json:"source_url"`
	Tier      store.Tier    `json:"tier"`
	Look      string        `json:"look"`
	Tags      []exportedTag `json:"tags"`
	CreatedAt time.Time     `json:"created_at"`
	UpdatedAt time.Time     `json:"updated_at"`
}

type exportedTag struct {
	Name  string `json:"name"`
	Color string `json:"color"`
}

// exportedPage has the editable source and, for the artifact itself, the
// standalone document made from it.
type exportedPage struct {
	ID         string `json:"id"`
	Path       string `json:"path,omitempty"`
	SourcePath string `json:"source_path,omitempty"`
}

type missingFile struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// writeArtifactFolder writes one artifact as a ZIP with everything under
// folder, and returns how many of its files could not be included. A file the
// blob store no longer has is such a gap; any other failure is an error.
func (ro *Router) writeArtifactFolder(ctx context.Context, dst io.Writer, folder string, a *store.ArtifactExport) (missing int, err error) {
	f := &artifactFolder{
		ro: ro, ctx: ctx, archive: zip.NewWriter(dst), path: folder + "/", artifact: a,
		manifest: artifactManifest{
			Format: artifactManifestFormat, Version: artifactManifestVersion,
			ArtifactID: a.ID, RenderOrigin: ro.cfg.RenderOrigin, EntryPage: "main", StatePath: "state.json",
			Artifact: artifactMetadata{
				Title: a.Title, SourceURL: a.SourceURL, Tier: a.Tier, Look: a.Look, Tags: []exportedTag{},
				CreatedAt: a.CreatedAt, UpdatedAt: a.UpdatedAt,
			},
			Assets: []exportedAsset{}, Missing: []missingFile{},
		},
	}
	for _, tag := range a.Tags {
		f.manifest.Artifact.Tags = append(f.manifest.Artifact.Tags, exportedTag{Name: tag.Name, Color: tag.Color})
	}
	if err := f.write(); err != nil {
		return 0, err
	}
	return len(f.manifest.Missing), nil
}

// artifactFolder is one artifact's folder being written.
type artifactFolder struct {
	ro       *Router
	ctx      context.Context
	archive  *zip.Writer
	path     string
	artifact *store.ArtifactExport
	manifest artifactManifest
}

func (f *artifactFolder) write() error {
	a := f.artifact
	source, sourceStored, err := f.addText("source.html", a.SourceBlobID)
	if err != nil {
		return err
	}
	main := exportedPage{ID: "main"}
	if sourceStored {
		main.SourcePath = "source.html"
	}
	var widget string
	if a.WidgetBlobID != "" {
		var stored bool
		if widget, stored, err = f.addText("widget-source.html", a.WidgetBlobID); err != nil {
			return err
		}
		if stored {
			f.manifest.Widget = &exportedPage{ID: "widget", SourcePath: "widget-source.html"}
		}
	}
	if a.HomeBlobID != "" {
		_, stored, err := f.addText("home-widget.json", a.HomeBlobID)
		if err != nil {
			return err
		}
		if stored {
			f.manifest.HomeWidget = "home-widget.json"
		}
	}
	if err := writeArchiveJSON(f.archive, f.path+f.manifest.StatePath, a.UpdatedAt, a.State); err != nil {
		return err
	}
	assets := append(a.Assets[:len(a.Assets):len(a.Assets)], f.earlierAssetsIn(source, widget)...)
	assetsStored, err := f.addAssets(assets)
	if err != nil {
		return err
	}
	if main.Path, err = f.addStandalone(source, assets, sourceStored && assetsStored); err != nil {
		return err
	}
	f.manifest.Pages = []exportedPage{main}
	if err := writeArchiveJSON(f.archive, f.path+"manifest.json", a.UpdatedAt, f.manifest); err != nil {
		return err
	}
	return f.archive.Close()
}

// addText copies a stored document into the folder and returns it. stored is
// false when the blob store no longer has it, which the manifest then lists.
func (f *artifactFolder) addText(name, blobID string) (text string, stored bool, err error) {
	text, err = f.ro.readBlobString(f.ctx, blobID)
	if errors.Is(err, fs.ErrNotExist) {
		f.addMissing(name, missingNotStored)
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("read %s: %w", name, err)
	}
	return text, true, writeArchiveFile(f.archive, f.path+name, f.artifact.UpdatedAt, []byte(text))
}

func (f *artifactFolder) addMissing(name, reason string) {
	f.manifest.Missing = append(f.manifest.Missing, missingFile{Path: name, Reason: reason})
}

// earlierAssetsIn finds assets of earlier versions that the current source or
// widget still names: a refetch replaces the assets but leaves the widget as it
// was. They are listed under their stored URL, so none of them stands in for a
// current asset fetched from the same address.
func (f *artifactFolder) earlierAssetsIn(source, widget string) []store.ArtifactAsset {
	if len(f.artifact.EarlierAssets) == 0 {
		return nil
	}
	path := "/a/" + f.artifact.ID + "/assets/"
	reference := regexp.MustCompile(regexp.QuoteMeta(path) + `([A-Za-z0-9_-]+)`)
	named := make(map[string]bool)
	for _, document := range []string{source, widget} {
		for _, match := range reference.FindAllStringSubmatch(document, -1) {
			named[match[1]] = true
		}
	}
	var assets []store.ArtifactAsset
	for _, asset := range f.artifact.EarlierAssets {
		if named[asset.ID] {
			asset.SourceURL = f.ro.assetURLPrefix(f.artifact.ID) + asset.ID
			assets = append(assets, asset)
		}
	}
	return assets
}

func (f *artifactFolder) addAssets(assets []store.ArtifactAsset) (allStored bool, err error) {
	allStored = true
	for i, view := range toAssetViews(assets).Assets {
		name := assetArchivePath(assets[i])
		stored, err := f.addAsset(name, assets[i])
		if err != nil {
			return false, fmt.Errorf("read asset %s: %w", view.ID, err)
		}
		if !stored {
			allStored = false
			continue
		}
		f.manifest.Assets = append(f.manifest.Assets, exportedAsset{assetView: view, Path: name})
	}
	return allStored, nil
}

func (f *artifactFolder) addAsset(name string, asset store.ArtifactAsset) (stored bool, err error) {
	body, err := f.ro.cfg.Blob.Get(f.ctx, asset.BlobID)
	if errors.Is(err, fs.ErrNotExist) {
		f.addMissing(name, missingNotStored)
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer body.Close()
	entry, err := createArchiveFile(f.archive, f.path+name, asset.CreatedAt)
	if err != nil {
		return false, err
	}
	_, err = io.Copy(entry, body)
	return true, err
}

// addStandalone writes the version that opens without Jigsmith. It needs every
// part it embeds: a page that looks whole but points at a file that is gone
// would be worse than a listed gap.
func (f *artifactFolder) addStandalone(source string, assets []store.ArtifactAsset, complete bool) (path string, err error) {
	const name = "index.html"
	if !complete {
		f.addMissing(name, missingNotStored)
		return "", nil
	}
	if f.standaloneSize(source, assets) > standaloneHTMLLimit {
		f.addMissing(name, missingTooLarge)
		return "", nil
	}
	doc, err := f.ro.standaloneHTML(f.ctx, f.artifact.Artifact, source, assets)
	if err != nil {
		return "", fmt.Errorf("make %s: %w", name, err)
	}
	return name, writeArchiveFile(f.archive, f.path+name, f.artifact.UpdatedAt, []byte(doc))
}

// standaloneSize estimates the document before it is built: base64 takes four
// bytes for three, for every place an asset is embedded.
func (f *artifactFolder) standaloneSize(source string, assets []store.ArtifactAsset) int64 {
	size := int64(len(source))
	for _, asset := range assets {
		references := strings.Count(source, f.ro.assetURLPrefix(f.artifact.ID)+asset.ID)
		size += int64(max(references, 1)) * asset.SizeBytes / 3 * 4
	}
	return size
}
