package api

// Downloading the whole library from Settings (Exh-ypdk).
//
// The archive is streamed: its size is unknown until the end, and a library may
// be larger than this server's memory or spare disk. Headers therefore go out
// before the work is done, so a later failure cannot become an error page.
// Instead the connection is cut before the ZIP's directory is written, which
// leaves the browser with a failed download and a file no tool will open.
//
// Each artifact is assembled in a temporary file first (library_export_artifact.go).
// That keeps one slow reader from holding stored files open, and lets an
// artifact that changes midway be read again before any of it has been sent.
//
// docs/library-export.md describes the format.

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"mime"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/momja/Jigsmith/internal/messages"
	"github.com/momja/Jigsmith/internal/store"
)

const (
	libraryExportPath = "/settings/gallery.zip"

	libraryManifestFormat  = "jigsmith.library"
	libraryManifestVersion = 1

	// libraryStallTimeout ends a download whose reader has stopped reading. It
	// restarts with every write, so a slow connection may take as long as it needs.
	libraryStallTimeout = 2 * time.Minute
)

type libraryManifest struct {
	Format       string            `json:"format"`
	Version      int               `json:"version"`
	ExportedAt   time.Time         `json:"exported_at"`
	Artifacts    []libraryArtifact `json:"artifacts"`
	MissingCount int               `json:"missing_count"`
}

type libraryArtifact struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	Path         string `json:"path"`
	ManifestPath string `json:"manifest_path"`
	MissingCount int    `json:"missing_count"`
}

// exportLibrary streams every artifact the signed-in person owns as one ZIP.
//
// It is a page route, so a link works in every browser and sessionGate has
// already refused agent credentials and sent anyone signed out to the login
// page. Like the Settings page it takes no owner from the request.
func (ro *Router) exportLibrary(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	loc := requestLocale(r)
	if !ro.mayExportLibrary(r) {
		http.Error(w, messages.Text(loc, "server.api.status.unauthorized"), http.StatusUnauthorized)
		return
	}
	ownerID := ownerIDFromCtx(r.Context())
	if _, busy := ro.libraryExports.LoadOrStore(ownerID, struct{}{}); busy {
		w.Header().Set("Retry-After", "60")
		http.Error(w, messages.Text(loc, "server.api.libraryExport.busy"), http.StatusTooManyRequests)
		return
	}
	defer ro.libraryExports.Delete(ownerID)

	ids, err := ro.ownedArtifactIDs(r.Context(), ownerID)
	if err != nil {
		serverError(w, r, "export library: list artifacts", err)
		return
	}

	now := time.Now().UTC()
	filename := "jigsmith-gallery-" + now.Format(time.DateOnly) + ".zip"
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filename}))

	out := &stallGuardedWriter{w: w, control: http.NewResponseController(w)}
	e := &libraryExport{
		ro: ro, ownerID: ownerID, archive: zip.NewWriter(out), folders: make(map[string]bool),
		manifest: libraryManifest{Format: libraryManifestFormat, Version: libraryManifestVersion, ExportedAt: now, Artifacts: []libraryArtifact{}},
	}
	if err := e.write(r.Context(), ids, messages.Text(loc, "runtime.libraryExport.readme")); err != nil {
		if r.Context().Err() == nil {
			slog.ErrorContext(r.Context(), "export library: download aborted", slog.Any("error", err))
		}
		panic(http.ErrAbortHandler)
	}
	out.finish()
}

// mayExportLibrary admits a signed-in person, or the operator of an instance
// with no login. There a page request carries no credential, so one that does
// must be the operator's own, and a public instance's visitors are refused.
func (ro *Router) mayExportLibrary(r *http.Request) bool {
	if sessionAuthed(r.Context()) {
		return true
	}
	if ro.loginEnabled() {
		return false
	}
	return ro.matchesServiceToken(bearerToken(r)) ||
		(r.Header.Get("Authorization") == "" && !ro.cfg.Public.Enabled)
}

// ownedArtifactIDs lists the library with one read. Paging could skip an
// artifact when another is deleted between two pages.
func (ro *Router) ownedArtifactIDs(ctx context.Context, ownerID int64) ([]string, error) {
	artifacts, err := ro.cfg.Store.ListArtifacts(ctx, store.ListOptions{OwnerID: ownerID, Limit: math.MaxInt32})
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(artifacts))
	for i, a := range artifacts {
		ids[i] = a.ID
	}
	return ids, nil
}

// libraryExport is one download in progress.
type libraryExport struct {
	ro       *Router
	ownerID  int64
	archive  *zip.Writer
	folders  map[string]bool
	manifest libraryManifest
}

func (e *libraryExport) write(ctx context.Context, ids []string, readme string) error {
	if err := writeArchiveFile(e.archive, "README.txt", e.manifest.ExportedAt, []byte(readme)); err != nil {
		return err
	}
	for _, id := range ids {
		if err := e.addArtifact(ctx, id); err != nil {
			return fmt.Errorf("artifact %s: %w", id, err)
		}
	}
	if err := writeArchiveJSON(e.archive, "manifest.json", e.manifest.ExportedAt, e.manifest); err != nil {
		return err
	}
	return e.archive.Close()
}

// addArtifact assembles an artifact's folder on disk, then sends it.
func (e *libraryExport) addArtifact(ctx context.Context, id string) error {
	spool, err := os.CreateTemp("", "jigsmith-library-*.zip")
	if err != nil {
		return err
	}
	defer os.Remove(spool.Name())
	defer spool.Close()

	a, err := e.ro.cfg.Store.GetArtifactExport(ctx, e.ownerID, id)
	for {
		if err != nil {
			return err
		}
		if a == nil {
			return nil // deleted since the library was listed
		}
		if err := rewindEmpty(spool); err != nil {
			return err
		}
		folder := folderName(a.Title, a.ID, e.folders)
		missing, err := e.ro.writeArtifactFolder(ctx, spool, folder, a)
		if err != nil {
			return err
		}
		if missing > 0 {
			// An edit or deletion during the read can retire a file this copy
			// named. Only a file the current artifact still names is a gap.
			latest, err := e.ro.cfg.Store.GetArtifactExport(ctx, e.ownerID, id)
			if err != nil {
				return err
			}
			if latest == nil || !latest.SameContent(a) {
				a = latest
				continue
			}
			slog.WarnContext(ctx, "export library: artifact has missing files", slog.String("artifact_id", id), slog.Int("missing", missing))
		}
		if err := e.send(spool); err != nil {
			return err
		}
		e.folders[strings.ToLower(folder)] = true
		e.manifest.MissingCount += missing
		e.manifest.Artifacts = append(e.manifest.Artifacts, libraryArtifact{
			ID: a.ID, Title: a.Title, Path: folder, ManifestPath: folder + "/manifest.json", MissingCount: missing,
		})
		return nil
	}
}

func rewindEmpty(f *os.File) error {
	if err := f.Truncate(0); err != nil {
		return err
	}
	_, err := f.Seek(0, io.SeekStart)
	return err
}

// send copies a finished folder into the download without recompressing it.
func (e *libraryExport) send(spool *os.File) error {
	info, err := spool.Stat()
	if err != nil {
		return err
	}
	folder, err := zip.NewReader(spool, info.Size())
	if err != nil {
		return err
	}
	for _, file := range folder.File {
		if err := e.archive.Copy(file); err != nil {
			return err
		}
	}
	return e.archive.Flush()
}

// folderName is readable, accepted by every common file system, and unique. A
// title is arbitrary text, so only its letters and digits survive, in any
// script; part of the id tells apart artifacts that share a title.
func folderName(title, id string, taken map[string]bool) string {
	const maxTitle, maxID = 60, 8
	letters := []rune(strings.Join(strings.FieldsFunc(title, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r) && !unicode.IsMark(r)
	}), "-"))
	name := strings.Trim(string(letters[:min(len(letters), maxTitle)]), "-")
	if name == "" {
		name = "artifact"
	}
	shortID := unsafeFilenameChars.ReplaceAllString(id, "-")
	name += "-" + strings.Trim(shortID[:min(len(shortID), maxID)], "-.")
	unique := name
	for n := 2; taken[strings.ToLower(unique)]; n++ {
		unique = name + "-" + strconv.Itoa(n)
	}
	return unique
}

func writeArchiveFile(archive *zip.Writer, name string, modified time.Time, body []byte) error {
	entry, err := createArchiveFile(archive, name, modified)
	if err != nil {
		return err
	}
	_, err = entry.Write(body)
	return err
}

func writeArchiveJSON(archive *zip.Writer, name string, modified time.Time, value any) error {
	entry, err := createArchiveFile(archive, name, modified)
	if err != nil {
		return err
	}
	encoder := json.NewEncoder(entry)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	return encoder.Encode(value)
}

func createArchiveFile(archive *zip.Writer, name string, modified time.Time) (io.Writer, error) {
	return archive.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate, Modified: modified})
}

// stallGuardedWriter gives each write its own deadline. The server sets none,
// so a reader that stopped would otherwise hold the download open for good.
type stallGuardedWriter struct {
	w       http.ResponseWriter
	control *http.ResponseController
}

func (g *stallGuardedWriter) Write(p []byte) (int, error) {
	if err := g.setDeadline(time.Now().Add(libraryStallTimeout)); err != nil {
		return 0, err
	}
	return g.w.Write(p)
}

// finish sends what is buffered and lifts the deadline, which would otherwise
// outlive this response on a reused connection.
func (g *stallGuardedWriter) finish() {
	_ = g.control.Flush()
	_ = g.setDeadline(time.Time{})
}

func (g *stallGuardedWriter) setDeadline(at time.Time) error {
	err := g.control.SetWriteDeadline(at)
	if errors.Is(err, http.ErrNotSupported) {
		return nil
	}
	return err
}
