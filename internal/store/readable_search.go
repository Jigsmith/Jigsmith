package store

import "context"

func (s *SQLiteStore) SearchArtifactsReadableBy(ctx context.Context, viewer ViewerID, query string, limit, offset int) ([]*SharedArtifact, error) {
	statement, args := readableSearchQuery(viewer, query, limit, offset)
	return s.listArtifactsWithOwner(ctx, statement, args)
}

func readableSearchQuery(viewer ViewerID, query string, limit, offset int) (string, []any) {
	statement, args := readableSearchBase(viewer, query)
	return artifactListPage(statement, args, limit, offset)
}

// Both gallery searches and the canvas start from the same indexed set.
// UNION deduplicates self-grants. A public link never adds a row.
const readableGalleryRows = ` WHERE a.rowid IN (
			SELECT rowid FROM artifacts WHERE owner_id = ?
			UNION SELECT a.rowid` + sharedWithFrom + ` WHERE share_grants.recipient_id = ?)`

func readableSearchBase(viewer ViewerID, query string) (string, []any) {
	statement := `SELECT ` + artifactColsA + `, COALESCE(u.email, ''), COALESCE(u.external_id, '')
		FROM artifacts a LEFT JOIN users u ON u.id = a.owner_id` + readableGalleryRows
	args := []any{viewer, viewer}
	if match := ftsMatchExpression(query); match != "" {
		statement += ` AND a.rowid IN (SELECT rowid FROM artifacts_fts WHERE artifacts_fts MATCH ?)`
		args = append(args, match)
	}
	return statement, args
}

type ArtifactIndexEntry struct {
	ID, Title string
	HasGlance bool
}

// The canvas needs names and positions for the whole gallery. Avoid loading
// per-artifact settings, tags, versions or credentials until something is visible.
func (s *SQLiteStore) ReadableArtifactIndex(ctx context.Context, viewer ViewerID) ([]ArtifactIndexEntry, error) {
	rows, err := s.reads.QueryContext(ctx, `SELECT a.id, a.title, COALESCE(a.widget_blob_id, '') <> ''
		FROM artifacts a`+readableGalleryRows+`
		ORDER BY julianday(a.created_at) DESC, a.id DESC`, viewer, viewer)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var entries []ArtifactIndexEntry
	for rows.Next() {
		var entry ArtifactIndexEntry
		if err := rows.Scan(&entry.ID, &entry.Title, &entry.HasGlance); err != nil {
			return nil, err
		}
		entries = append(entries, entry)
	}
	return entries, rows.Err()
}
