package store

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestGetArtifactExportReadsTheOwnersCurrentVersion(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	owner, err := s.UpsertUser(ctx, "owner", "owner@example.test")
	require.NoError(t, err)
	recipient, err := s.UpsertUser(ctx, "recipient", "recipient@example.test")
	require.NoError(t, err)
	require.NoError(t, s.PutArtifact(ctx, &Artifact{ID: "a", OwnerID: owner.ID, Title: "Tool", SourceBlobID: "v1", Tier: Tier1}))
	_, err = s.CreateGrant(ctx, owner.ID, "a", recipient.ID)
	require.NoError(t, err)

	asset := func(id string) []ArtifactAsset {
		return []ArtifactAsset{{ID: id, BlobID: "blob-" + id, SourceURL: "https://example.test/x", ContentType: "image/png"}}
	}
	_, err = s.ReplaceArtifactAssets(ctx, owner.ID, "a", "one", asset("old"))
	require.NoError(t, err)
	body := "v2"
	home := HomeContent{BlobID: "home", SourceID: body, Title: "Home"}
	_, err = s.CommitVersion(ctx, owner.ID, "a", VersionChange{BodyBlobID: &body, Home: &home})
	require.NoError(t, err)
	_, err = s.ReplaceArtifactAssets(ctx, owner.ID, "a", "two", asset("new"))
	require.NoError(t, err)
	require.NoError(t, s.SetState(ctx, OwnerID(owner.ID), "a", ViewerID(owner.ID), "note", "mine"))
	require.NoError(t, s.SetStateAsViewer(ctx, ViewerID(recipient.ID), "a", "note", "theirs"))

	e, err := s.GetArtifactExport(ctx, owner.ID, "a")
	require.NoError(t, err)
	require.NotNil(t, e)
	assert.Equal(t, "v2", e.SourceBlobID)
	assert.Equal(t, "home", e.HomeBlobID)
	assert.Equal(t, map[string]string{"note": "mine"}, e.State)
	require.Len(t, e.Assets, 1)
	assert.Equal(t, "new", e.Assets[0].ID)
	require.Len(t, e.EarlierAssets, 1)
	assert.Equal(t, "old", e.EarlierAssets[0].ID)

	// A grant lets someone open the artifact, not take it away.
	for _, other := range []int64{recipient.ID, 0} {
		e, err := s.GetArtifactExport(ctx, other, "a")
		require.NoError(t, err)
		assert.Nil(t, e)
	}
}
