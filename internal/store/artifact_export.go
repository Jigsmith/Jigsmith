package store

import (
	"context"
	"database/sql"
	"errors"
	"slices"
)

// ArtifactExport is one artifact as its owner would take it away: the current
// version, the owner's own saved data and the assets, all read at one moment.
// Recipients' separate data, shares and earlier versions are not part of it.
type ArtifactExport struct {
	*Artifact
	HomeBlobID string
	State      map[string]string
	Assets     []ArtifactAsset
	// EarlierAssets belonged to earlier versions. The current source or widget
	// may still name one by its stored URL.
	EarlierAssets []ArtifactAsset
}

// SameContent reports whether both exports name the same stored files.
func (e *ArtifactExport) SameContent(other *ArtifactExport) bool {
	sameFile := func(a, b ArtifactAsset) bool { return a.ID == b.ID && a.BlobID == b.BlobID }
	return e.SourceBlobID == other.SourceBlobID && e.WidgetBlobID == other.WidgetBlobID &&
		e.HomeBlobID == other.HomeBlobID && slices.EqualFunc(e.Assets, other.Assets, sameFile)
}

// GetArtifactExport reads an owner's artifact from a single snapshot, so its
// saved data and assets are the ones that went with its source. Like
// GetArtifact, it answers (nil, nil) for an artifact the owner does not have.
func (s *SQLiteStore) GetArtifactExport(ctx context.Context, ownerID int64, id string) (*ArtifactExport, error) {
	tx, err := s.reads.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback() //nolint:errcheck // a read has nothing to commit

	a, err := readOwnedArtifact(ctx, tx, ownerID, id)
	if err != nil || a == nil {
		return nil, err
	}
	e := &ArtifactExport{Artifact: a}
	err = tx.QueryRowContext(ctx, `SELECT home_blob_id FROM artifact_versions WHERE artifact_id = ? AND seq = ?`,
		id, a.VersionSeq).Scan(&e.HomeBlobID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if e.State, err = readState(ctx, tx, OwnerID(ownerID), id, ViewerID(ownerID)); err != nil {
		return nil, err
	}
	if e.Assets, err = readAssets(ctx, tx, `SELECT id, artifact_id, generation_id, source_url, blob_id, content_type, size_bytes, created_at
		   FROM artifact_assets WHERE artifact_id = ? ORDER BY created_at, source_url`, id); err != nil {
		return nil, err
	}
	e.EarlierAssets, err = readAssets(ctx, tx, `SELECT id, artifact_id, generation_id, source_url, blob_id, content_type, size_bytes, created_at
		   FROM artifact_version_assets
		  WHERE artifact_id = ?1 AND id NOT IN (SELECT id FROM artifact_assets WHERE artifact_id = ?1)
		  GROUP BY id ORDER BY id`, id)
	return e, err
}

func readAssets(ctx context.Context, q rowsQueryer, query string, args ...any) ([]ArtifactAsset, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanAssets(rows)
}
