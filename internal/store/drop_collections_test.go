package store

import (
	"context"
	"testing"

	"github.com/pressly/goose/v3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// An upgrade drops collections that hold rows and leaves the artifact and its
// tags alone; a rollback gives older builds empty tables to query.
func TestDropCollectionsMigration(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	require.NoError(t, s.PutArtifact(ctx, &Artifact{ID: "tool", OwnerID: alice, Title: "Tool", SourceBlobID: "body", Tier: Tier1}))
	require.NoError(t, s.CreateTag(ctx, &Tag{ID: "tag", OwnerID: alice, Name: "work"}))
	require.NoError(t, s.AddArtifactTag(ctx, alice, "tool", "tag"))

	require.NoError(t, goose.DownTo(s.db, "migrations", 81))
	_, err := s.db.Exec(`INSERT INTO collections (id, owner_id, name) VALUES ('shelf', ?, 'Reading');
		INSERT INTO artifact_collections (artifact_id, collection_id) VALUES ('tool', 'shelf')`, alice)
	require.NoError(t, err)
	require.NoError(t, goose.Up(s.db, "migrations"))

	var tables int
	require.NoError(t, s.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name LIKE '%collection%'`).Scan(&tables))
	assert.Zero(t, tables)
	found, err := s.ListArtifacts(ctx, ListOptions{OwnerID: alice, Tags: []string{"work"}})
	require.NoError(t, err)
	require.Len(t, found, 1)
	assert.Equal(t, "tool", found[0].ID)
}
