// The trash (Exh-aux9).
//
// Deleting an artifact sets trashed_at and nothing else, so its versions,
// saved data, tags, assets and shares stay exactly as they were. The
// live_artifacts view leaves such rows out, and every other query in this
// package reads that view: to them a trashed artifact does not exist, for its
// owner as much as for anyone else. This file holds the only ways to list one,
// bring it back, or erase it.
package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// TrashedArtifact is a deleted artifact its owner can still restore.
type TrashedArtifact struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	TrashedAt time.Time `json:"trashed_at"`
	// PurgeAt is when it becomes due to be erased.
	PurgeAt time.Time `json:"purge_at"`
}

// TrashStore keeps deleted artifacts until they are restored or erased.
type TrashStore interface {
	// TrashArtifact moves an artifact out of the gallery until purgeAt. One
	// already in the trash is ErrNotFound, like any other write to it.
	TrashArtifact(ctx context.Context, ownerID int64, id string, purgeAt time.Time) error
	// ListTrash returns the owner's trash, most recently deleted first.
	ListTrash(ctx context.Context, ownerID int64) ([]TrashedArtifact, error)
	// RestoreArtifact returns an artifact to the gallery with everything it had,
	// shares included.
	RestoreArtifact(ctx context.Context, ownerID int64, id string) error
	// DeleteTrashedArtifact erases an artifact and returns the blob ids it
	// queued for deletion, for the caller to hand to DrainBlobDeletions. Only
	// the trash can be erased: a stale page cannot erase a restored artifact.
	DeleteTrashedArtifact(ctx context.Context, ownerID int64, id string) ([]string, error)
	// PurgeTrash erases every artifact, of any owner, that is due by now, and
	// reports how many. Their blobs are left on the deletion queue.
	PurgeTrash(ctx context.Context, now time.Time) (int, error)
}

func (s *SQLiteStore) TrashArtifact(ctx context.Context, ownerID int64, id string, purgeAt time.Time) error {
	return s.execOwned(ctx,
		"UPDATE artifacts SET trashed_at=?, purge_at=? WHERE id=? AND owner_id=? AND trashed_at IS NULL",
		time.Now().Unix(), purgeAt.Unix(), id, ownerID)
}

func (s *SQLiteStore) ListTrash(ctx context.Context, ownerID int64) ([]TrashedArtifact, error) {
	rows, err := s.reads.QueryContext(ctx, `SELECT id, title, trashed_at, purge_at FROM artifacts
		WHERE owner_id=? AND trashed_at IS NOT NULL ORDER BY trashed_at DESC, id`, ownerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	trash := []TrashedArtifact{}
	for rows.Next() {
		var a TrashedArtifact
		var trashed, purge int64
		if err := rows.Scan(&a.ID, &a.Title, &trashed, &purge); err != nil {
			return nil, err
		}
		a.TrashedAt, a.PurgeAt = time.Unix(trashed, 0).UTC(), time.Unix(purge, 0).UTC()
		trash = append(trash, a)
	}
	return trash, rows.Err()
}

func (s *SQLiteStore) RestoreArtifact(ctx context.Context, ownerID int64, id string) error {
	return s.execOwned(ctx,
		"UPDATE artifacts SET trashed_at=NULL, purge_at=NULL WHERE id=? AND owner_id=? AND trashed_at IS NOT NULL",
		id, ownerID)
}

func (s *SQLiteStore) DeleteTrashedArtifact(ctx context.Context, ownerID int64, id string) ([]string, error) {
	return s.eraseTrashed(ctx, id, "owner_id=?", ownerID)
}

func (s *SQLiteStore) PurgeTrash(ctx context.Context, now time.Time) (int, error) {
	due, err := s.dueTrash(ctx, now)
	if err != nil {
		return 0, err
	}
	purged := 0
	for _, id := range due {
		// Checked again as it is erased: its owner may have restored it since.
		_, err := s.eraseTrashed(ctx, id, "purge_at<=?", now.Unix())
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return purged, err
		}
		purged++
	}
	return purged, nil
}

func (s *SQLiteStore) dueTrash(ctx context.Context, now time.Time) ([]string, error) {
	rows, err := s.reads.QueryContext(ctx,
		"SELECT id FROM artifacts WHERE trashed_at IS NOT NULL AND purge_at<=? ORDER BY purge_at, id", now.Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// eraseTrashed removes a trashed artifact that also meets condition — its
// tags, collections, shares, origin decisions, state and versions going with
// it by ON DELETE CASCADE — and returns the blob ids it enqueued for deletion
// (blobqueue.go).
//
// Reading the blob ids, dropping the row and enqueuing what is now
// unreferenced happen in one transaction, which is what makes the intent to
// delete those bytes durable at the same instant the last reference to them
// disappears. Nothing outside this transaction could reconstruct that list
// afterwards: once the rows are gone, nothing names the blobs. It is also what
// makes restoring and erasing exclusive: whichever commits first leaves the
// other nothing to match.
func (s *SQLiteStore) eraseTrashed(ctx context.Context, id, condition string, arg int64) ([]string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }() // no-op once committed

	var body, widget string
	err = tx.QueryRowContext(ctx,
		"SELECT source_blob_id, widget_blob_id FROM artifacts WHERE id=? AND trashed_at IS NOT NULL AND "+condition,
		id, arg).Scan(&body, &widget)
	if errors.Is(err, sql.ErrNoRows) {
		// Another owner's artifact and one that never existed are the same
		// answer here, as everywhere else on this interface.
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	// Read before the delete: ON DELETE CASCADE takes the version and asset rows
	// with the artifact, and once they are gone nothing names those blobs
	// (av-20fk). An older version's body is a blob no other row names.
	versionBlobs, err := versionBlobIDs(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	assetBlobs, err := assetBlobIDs(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM artifacts WHERE id=?", id); err != nil {
		return nil, err
	}
	condemned := append([]string{body, widget}, versionBlobs...)
	queued, err := enqueueUnreferencedBlobs(ctx, tx, append(condemned, assetBlobs...)...)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return queued, nil
}
