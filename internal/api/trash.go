package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/momja/Jigsmith/internal/messages"
)

// The trash (Exh-aux9): deleting an artifact keeps it for the retention
// period, listed in Settings, and then erases it. The store keeps trashed
// artifacts out of everything else (internal/store/trash.go).

const (
	envTrashRetentionDays = "TRASH_RETENTION_DAYS"
	// DefaultTrashRetentionDays applies when TRASH_RETENTION_DAYS is unset.
	DefaultTrashRetentionDays = 30
	maxTrashRetentionDays     = 3650
	trashPurgeInterval        = time.Hour
)

// TrashRetentionDaysFromEnv reads TRASH_RETENTION_DAYS, a whole number of
// days. Anything else is an error the caller makes fatal: an instance that
// erases sooner or later than its operator wrote is worse than one that does
// not start. Zero is refused too, since it would quietly turn the trash off.
func TrashRetentionDaysFromEnv() (int, error) {
	raw := strings.TrimSpace(os.Getenv(envTrashRetentionDays))
	if raw == "" {
		return DefaultTrashRetentionDays, nil
	}
	days, err := strconv.Atoi(raw)
	if err != nil || days < 1 || days > maxTrashRetentionDays {
		return 0, errors.New(messages.Text(messages.EnglishUS, "server.api.trash.retentionDaysInvalid",
			"name", envTrashRetentionDays, "max", maxTrashRetentionDays, "value", strconv.Quote(raw)))
	}
	return days, nil
}

func (c Config) trashRetentionDays() int {
	if c.TrashRetentionDays > 0 {
		return c.TrashRetentionDays
	}
	return DefaultTrashRetentionDays
}

// deleteArtifact moves an artifact to the trash.
func (ro *Router) deleteArtifact(w http.ResponseWriter, r *http.Request) {
	id := urlParamID(r, "artifactID")
	purgeAt := time.Now().AddDate(0, 0, ro.cfg.trashRetentionDays())
	if err := ro.cfg.Store.TrashArtifact(r.Context(), ownerIDFromCtx(r.Context()), id, purgeAt); err != nil {
		writeArtifactError(w, r, "delete artifact", err)
		return
	}
	slog.InfoContext(r.Context(), "artifact moved to trash", slog.String("id", id))
	w.WriteHeader(http.StatusNoContent)
}

func (ro *Router) listTrash(w http.ResponseWriter, r *http.Request) {
	trash, err := ro.cfg.Store.ListTrash(r.Context(), ownerIDFromCtx(r.Context()))
	if err != nil {
		serverError(w, r, "list trash", err)
		return
	}
	writeJSON(w, http.StatusOK, trash)
}

func (ro *Router) restoreTrashedArtifact(w http.ResponseWriter, r *http.Request) {
	id := urlParamID(r, "artifactID")
	if err := ro.cfg.Store.RestoreArtifact(r.Context(), ownerIDFromCtx(r.Context()), id); err != nil {
		writeArtifactError(w, r, "restore artifact", err)
		return
	}
	slog.InfoContext(r.Context(), "artifact restored from trash", slog.String("id", id))
	w.WriteHeader(http.StatusNoContent)
}

// deleteTrashedArtifact erases an artifact that is already in the trash.
func (ro *Router) deleteTrashedArtifact(w http.ResponseWriter, r *http.Request) {
	id := urlParamID(r, "artifactID")
	queued, err := ro.cfg.Store.DeleteTrashedArtifact(r.Context(), ownerIDFromCtx(r.Context()), id)
	if err != nil {
		writeArtifactError(w, r, "delete trashed artifact", err)
		return
	}
	slog.InfoContext(r.Context(), "artifact deleted permanently", slog.String("id", id))

	// The rows are gone and the bytes are condemned in writing; now remove
	// them (av-8gyd). A 500 here reports a delete that only half happened —
	// the artifact is gone but its file is still on disk — and that is the
	// honest status even though retrying the request now 404s. It is not a
	// permanent leak: the queue row survives the failure, so the next purge
	// finishes the job.
	if err := ro.reclaimBlobs(r.Context(), queued); err != nil {
		serverError(w, r, "delete trashed artifact blobs", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// StartTrashPurge erases expired artifacts now and then every hour until ctx
// ends. What a stopped server misses, its next start catches up on.
func (ro *Router) StartTrashPurge(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(trashPurgeInterval)
		defer ticker.Stop()
		for {
			ro.purgeTrash(ctx, time.Now())
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
}

func (ro *Router) purgeTrash(ctx context.Context, now time.Time) {
	purged, err := ro.cfg.Store.PurgeTrash(ctx, now)
	if err != nil {
		slog.ErrorContext(ctx, "purge trash", slog.Any("error", err))
	}
	if purged > 0 {
		slog.InfoContext(ctx, "purged expired artifacts from the trash", slog.Int("count", purged))
	}
	// Drained even when nothing was purged, to retry what failed last time.
	if _, err := ro.cfg.Store.DrainAllBlobDeletions(ctx, ro.cfg.Blob); err != nil {
		slog.WarnContext(ctx, "drain queued blob deletions", slog.Any("error", err))
	}
}

// trashPanelView is the Trash section of Settings.
type trashPanelView struct {
	RetentionDays int
	// RefreshHeaders authorizes htmx's refresh of the list, as agentGrantsPanel
	// explains.
	RefreshHeaders string
	Artifacts      []trashRowView
}

type trashRowView struct {
	ID, Title, Deleted, Purged string
}

func (ro *Router) trashPanel(r *http.Request) (*trashPanelView, error) {
	trash, err := ro.cfg.Store.ListTrash(r.Context(), ownerIDFromCtx(r.Context()))
	if err != nil {
		return nil, err
	}
	headers := map[string]string{}
	if token := ro.pageCredentials(r).Token; token != "" {
		headers["Authorization"] = "Bearer " + token
	}
	encoded, err := json.Marshal(headers)
	if err != nil {
		return nil, err
	}
	view := &trashPanelView{RetentionDays: ro.cfg.trashRetentionDays(), RefreshHeaders: string(encoded)}
	loc := requestLocale(r)
	for _, a := range trash {
		view.Artifacts = append(view.Artifacts, trashRowView{
			ID: a.ID, Title: a.Title,
			Deleted: messages.Date(loc, a.TrashedAt, messages.DateTimeUTC),
			Purged:  messages.Date(loc, a.PurgeAt, messages.DateTimeUTC),
		})
	}
	return view, nil
}

// trashPartial re-renders the list for the Settings page, to the same people
// who can open that page.
func (ro *Router) trashPartial(w http.ResponseWriter, r *http.Request) {
	if !ro.mayManageAgentGrants(r) {
		fragmentNotFound(w, r)
		return
	}
	view, err := ro.trashPanel(r)
	if err != nil {
		fragmentServerError(w, r, "trash partial list", err)
		return
	}
	fragment, err := renderPage(requestLocale(r), "trashPanelBody", view)
	if err != nil {
		fragmentServerError(w, r, "trash partial render", err)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	fmt.Fprint(w, fragment)
}
