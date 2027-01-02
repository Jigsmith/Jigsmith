package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/pressly/goose/v3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// eraseArtifact permanently deletes a live artifact the way its owner does:
// through the trash.
func eraseArtifact(ctx context.Context, s *SQLiteStore, ownerID int64, id string) ([]string, error) {
	if err := s.TrashArtifact(ctx, ownerID, id, time.Now().Add(time.Hour)); err != nil {
		return nil, err
	}
	return s.DeleteTrashedArtifact(ctx, ownerID, id)
}

func trash(t *testing.T, s *SQLiteStore, owner int64, id string, purgeAt time.Time) {
	t.Helper()
	require.NoError(t, s.TrashArtifact(t.Context(), owner, id, purgeAt))
}

// putUsedArtifact seeds an artifact with something in every place a person can
// reach it from: bob can open alice's, and both have used it.
func putUsedArtifact(t *testing.T, s *SQLiteStore, id string) {
	t.Helper()
	ctx := t.Context()
	putOwnedArtifact(t, s, alice, id)
	_, err := s.CommitVersion(ctx, alice, id, VersionChange{BodyBlobID: strPtr("second-" + id)})
	require.NoError(t, err)
	_, err = s.ReplaceArtifactAssets(ctx, alice, id, "generation", []ArtifactAsset{asset("live-"+id, "https://seed.test/live", "live-asset-"+id)})
	require.NoError(t, err)
	require.NoError(t, s.AddArtifactTag(ctx, alice, id, "tag-"+id))
	_, err = s.CreateGrant(ctx, alice, id, bob)
	require.NoError(t, err)
	require.NoError(t, s.UpdateArtifact(ctx, alice, id, map[string]any{"inference_approved": true}))
	require.NoError(t, s.SetInferenceConsent(ctx, ViewerID(bob), id, true))
	for _, viewer := range []int64{alice, bob} {
		require.NoError(t, s.SetStateAsViewer(ctx, ViewerID(viewer), id, "mine", fmt.Sprint(viewer)))
		require.NoError(t, s.SetArtifactStarred(ctx, ViewerID(viewer), id, true))
		require.NoError(t, s.SetRelayGrant(ctx, viewer, id, RelayGrant{Allowed: true}))
		require.NoError(t, s.PutRelaySchedule(ctx, relayJob(viewer, id), 10))
		connection := fmt.Sprintf("connection-%d-%s", viewer, id)
		require.NoError(t, s.CreateConnection(ctx, &ConnectionRecord{ID: connection, OwnerID: viewer, Name: connection,
			Provider: "bearer", Kind: "native", RecipeJSON: "{}", EncryptedSecret: "sealed"}, -1))
		require.NoError(t, s.PutConnectionGrant(ctx, ConnectionGrantRecord{ArtifactID: id, ConnectionID: connection, ViewerID: viewer}))
	}
}

func relayJob(viewer int64, id string) RelaySchedule {
	return RelaySchedule{ID: fmt.Sprintf("job-%d-%s", viewer, id), ViewerID: viewer, ArtifactID: id,
		URL: "https://api.example.test", StateKey: "data", IntervalSeconds: 3600, NextRunAt: 100, Enabled: true}
}

// rowsOf returns every stored row about an artifact, from whichever tables
// name it, so a test need not know which those are.
func rowsOf(t *testing.T, s *SQLiteStore, id string) map[string][]string {
	t.Helper()
	tables := map[string]string{"artifacts": "id"}
	rows, err := s.db.Query(`SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c
		WHERE m.type='table' AND c.name='artifact_id'`)
	require.NoError(t, err)
	for _, table := range scanStrings(t, rows) {
		tables[table] = "artifact_id"
	}
	stored := map[string][]string{}
	for table, column := range tables {
		rows, err := s.db.Query("SELECT * FROM "+table+" WHERE "+column+"=?", id)
		require.NoError(t, err)
		columns, err := rows.Columns()
		require.NoError(t, err)
		for rows.Next() {
			values := make([]any, len(columns))
			for i := range values {
				values[i] = new(any)
			}
			require.NoError(t, rows.Scan(values...))
			line := ""
			for i, value := range values {
				line += fmt.Sprintf("%s=%v ", columns[i], *value.(*any))
			}
			stored[table] = append(stored[table], line)
		}
		require.NoError(t, rows.Err())
		require.NoError(t, rows.Close())
	}
	return stored
}

func scanStrings(t *testing.T, rows *sql.Rows) []string {
	t.Helper()
	defer rows.Close()
	var out []string
	for rows.Next() {
		var value string
		require.NoError(t, rows.Scan(&value))
		out = append(out, value)
	}
	require.NoError(t, rows.Err())
	return out
}

// The owner of a trashed artifact gets the answer a stranger gets, from every
// method that takes an owner, and writes nothing.
func TestTrashedArtifactIsAbsentToItsOwner(t *testing.T) {
	for _, tc := range ownerCases() {
		t.Run(tc.name, func(t *testing.T) {
			s := newTestStore(t)
			ctx := t.Context()
			putOwnedArtifact(t, s, alice, "alices")
			require.NoError(t, s.AddArtifactTag(ctx, alice, "alices", "tag-alices"))
			trash(t, s, alice, "alices", time.Now().Add(time.Hour))
			before := rowsOf(t, s, "alices")

			empty, err := tc.run(ctx, s, alice, "alices")
			switch tc.deny {
			case denyEmptyRead:
				require.NoError(t, err)
				assert.True(t, empty)
			case denyErrNotFound:
				require.ErrorIs(t, err, ErrNotFound)
			case denySilentNoop:
				require.NoError(t, err)
			}
			assert.Equal(t, before, rowsOf(t, s, "alices"))
		})
	}
}

// trashReads are the ways to reach an artifact that ownerCases does not hold:
// listings, counts, viewers who are not the owner, and the render surface.
// Each reports whether viewer finds the artifact "app".
func trashReads() map[string]func(context.Context, *SQLiteStore, int64) (bool, error) {
	version := func(s *SQLiteStore) int { // the head, asked for before it was trashed
		var seq int
		_ = s.db.QueryRow("SELECT MAX(seq) FROM artifact_versions WHERE artifact_id='app'").Scan(&seq)
		return seq
	}
	target := func(s *SQLiteStore, viewer int64) ActionTarget {
		return ActionTarget{ArtifactID: "app", Viewer: ViewerID(viewer), SourceRevision: ContentRevision("second-app"), Version: version(s), Key: "mine"}
	}
	return map[string]func(context.Context, *SQLiteStore, int64) (bool, error){
		"ListArtifacts": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.ListArtifacts(ctx, ListOptions{OwnerID: v})
			return len(got) > 0, err
		},
		"ListArtifacts search": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.ListArtifacts(ctx, ListOptions{OwnerID: v, Query: "seedsearchterm"})
			return len(got) > 0, err
		},
		"ListArtifactActivity": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.ListArtifactActivity(ctx, v, 10, 0)
			return len(got) > 0, err
		},
		"ListViewerGallery": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.ListViewerGallery(ctx, ViewerID(v), ViewerGalleryOptions{})
			return len(got) > 0, err
		},
		"SearchArtifactsReadableBy": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.SearchArtifactsReadableBy(ctx, ViewerID(v), "seedsearchterm", 10, 0)
			return len(got) > 0, err
		},
		"ListArtifactsSharedWith": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.ListArtifactsSharedWith(ctx, ViewerID(v), SharedListOptions{})
			return len(got) > 0, err
		},
		"SharedWithOwners": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.SharedWithOwners(ctx, ViewerID(v))
			return len(got) > 0, err
		},
		"SpaceCounts": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			with, by, err := s.SpaceCounts(ctx, ViewerID(v))
			return with+by > 0, err
		},
		"GetArtifactReadableBy": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			a, err := s.GetArtifactReadableBy(ctx, ViewerID(v), "app")
			return a != nil, err
		},
		"SetArtifactStarred": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			return true, s.SetArtifactStarred(ctx, ViewerID(v), "app", true)
		},
		"RecordArtifactOpened": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			return true, s.RecordArtifactOpened(ctx, ViewerID(v), "app")
		},
		"GetStateAsViewer": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.GetStateAsViewer(ctx, ViewerID(v), "app")
			return len(got) > 0, err
		},
		"SetStateAsViewer": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			return true, s.SetStateAsViewer(ctx, ViewerID(v), "app", "mine", "late", version(s))
		},
		"CompareStateAsViewer": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			return true, s.CompareStateAsViewer(ctx, ViewerID(v), "app", StateEdit{Key: strPtr("mine"), Value: strPtr("later"), Version: version(s)})
		},
		"StatePrincipalAsViewer": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			_, _, err := s.StatePrincipalAsViewer(ctx, ViewerID(v), "app")
			return true, err
		},
		"ReadAction": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			_, err := s.ReadAction(ctx, target(s, v), "op")
			if errors.Is(err, ErrActionApproval) { // found, though nobody has approved it
				err = nil
			}
			return true, err
		},
		"HasInferenceConsent": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			return s.HasInferenceConsent(ctx, ViewerID(v), "app")
		},
		"SetInferenceConsent": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			return true, s.SetInferenceConsent(ctx, ViewerID(v), "app", true)
		},
		"ListInferencePermissions": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.ListInferencePermissions(ctx, ViewerID(v))
			return len(got) > 0, err
		},
		"RuntimePromptRevision": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			_, err := s.RuntimePromptRevision(ctx, v, "app", "ai")
			return true, err
		},
		"ArtifactPermissions": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.ArtifactPermissions(ctx, v, "app", "", "")
			return got != nil, err
		},
		"PermissionSites": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.PermissionSites(ctx, v, "app", PermissionSiteQuery{})
			return len(got) > 0, err
		},
		"ListConnectionGrants": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.ListConnectionGrants(ctx, v, "app")
			return len(got) > 0, err
		},
		"GetGrantedConnection": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			_, err := s.GetGrantedConnection(ctx, v, "app", fmt.Sprintf("connection-%d-app", v))
			return true, err
		},
		"ConnectionArtifacts": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.ConnectionArtifacts(ctx, v, fmt.Sprintf("connection-%d-app", v))
			return len(got) > 0, err
		},
		"ClaimRelaySchedules": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			_, err := s.db.ExecContext(ctx, "UPDATE relay_schedules SET next_run_at=100")
			if err != nil {
				return false, err
			}
			got, err := s.ClaimRelaySchedules(ctx, time.Now(), 10)
			return len(got) > 0, err
		},
		"SaveRelaySnapshot": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			if _, err := s.db.ExecContext(ctx, "UPDATE relay_schedules SET next_run_at=100"); err != nil {
				return false, err
			}
			before := &Artifact{ID: "app", OwnerID: alice, ShareStateMode: ShareStateOwn, VersionSeq: version(s)}
			return true, s.SaveRelaySnapshot(ctx, relayJob(v, "app"), before, 200, "fetched")
		},
		"MobileLibrary": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			got, err := s.MobileLibrary(ctx, v, "", 10)
			return len(got) > 0, err
		},
		"ArtifactIDForShareLinkReadableBy": func(ctx context.Context, s *SQLiteStore, v int64) (bool, error) {
			id, err := s.ArtifactIDForShareLinkReadableBy(ctx, ViewerID(v), "share-app")
			return id != "", err
		},
		"GetArtifactUnscoped": func(ctx context.Context, s *SQLiteStore, _ int64) (bool, error) {
			a, err := s.GetArtifactUnscoped(ctx, "app")
			return a != nil, err
		},
		"GetAnonymousShareUnscoped": func(ctx context.Context, s *SQLiteStore, _ int64) (bool, error) {
			sh, err := s.GetAnonymousShareUnscoped(ctx, "share-app")
			return sh != nil, err
		},
		"ArtifactAssetsUnscoped": func(ctx context.Context, s *SQLiteStore, _ int64) (bool, error) {
			got, err := s.ArtifactAssetsUnscoped(ctx, "app")
			return len(got) > 0, err
		},
		"GetArtifactAssetUnscoped": func(ctx context.Context, s *SQLiteStore, _ int64) (bool, error) {
			a, err := s.GetArtifactAssetUnscoped(ctx, "app", "live-app")
			return a != nil, err
		},
	}
}

// Every other way in finds the artifact before it is trashed, misses it while
// it is there, and finds it again once it is restored.
func TestTrashedArtifactIsAbsentToEveryViewer(t *testing.T) {
	for name, read := range trashReads() {
		t.Run(name, func(t *testing.T) {
			s := newTestStore(t)
			putUsedArtifact(t, s, "app")
			found := func() map[int64]bool {
				t.Helper()
				by := map[int64]bool{}
				for _, viewer := range []int64{alice, bob} {
					ok, err := read(t.Context(), s, viewer)
					if errors.Is(err, ErrNotFound) {
						ok, err = false, nil
					}
					require.NoError(t, err)
					by[viewer] = ok
				}
				return by
			}
			before := found()
			require.True(t, before[alice] || before[bob], "the fixture must be reachable this way")

			trash(t, s, alice, "app", time.Now().Add(time.Hour))
			kept := rowsOf(t, s, "app")
			delete(kept, "relay_schedules") // two reads above reset the clock
			require.Equal(t, map[int64]bool{alice: false, bob: false}, found())
			after := rowsOf(t, s, "app")
			delete(after, "relay_schedules")
			require.Equal(t, kept, after, "nothing may be written to a trashed artifact")

			require.NoError(t, s.RestoreArtifact(t.Context(), alice, "app"))
			require.Equal(t, before, found())
		})
	}
}

func TestRestoringReturnsEverything(t *testing.T) {
	s := newTestStore(t)
	ctx := t.Context()
	putUsedArtifact(t, s, "app")
	before := rowsOf(t, s, "app")
	for _, table := range []string{"artifacts", "artifact_versions", "artifact_state", "artifact_tags", "artifact_assets", "share_links", "share_grants"} {
		require.NotEmpty(t, before[table], table)
	}
	usage, err := s.StorageUsage(ctx, alice)
	require.NoError(t, err)
	require.Positive(t, usage)

	trash(t, s, alice, "app", time.Now().Add(time.Hour))
	trashed, err := s.StorageUsage(ctx, alice)
	require.NoError(t, err)
	assert.Equal(t, usage, trashed, "the trash still takes up space")
	pending, err := s.PendingBlobDeletions(ctx)
	require.NoError(t, err)
	assert.Empty(t, pending)

	require.NoError(t, s.RestoreArtifact(ctx, alice, "app"))
	assert.Equal(t, before, rowsOf(t, s, "app"))
}

func TestTrashBelongsToItsOwner(t *testing.T) {
	s := newTestStore(t)
	ctx := t.Context()
	putOwnedArtifact(t, s, alice, "first")
	putOwnedArtifact(t, s, alice, "second")
	purgeAt := time.Now().Add(30 * 24 * time.Hour)
	trash(t, s, alice, "first", purgeAt)
	trash(t, s, alice, "second", purgeAt)
	_, err := s.db.Exec("UPDATE artifacts SET trashed_at=trashed_at-60 WHERE id='second'")
	require.NoError(t, err)

	list, err := s.ListTrash(ctx, alice)
	require.NoError(t, err)
	require.Len(t, list, 2)
	assert.Equal(t, "first", list[0].ID, "most recently deleted first")
	assert.Equal(t, purgeAt.Unix(), list[0].PurgeAt.Unix())
	assert.WithinDuration(t, time.Now(), list[0].TrashedAt, time.Minute)

	list, err = s.ListTrash(ctx, bob)
	require.NoError(t, err)
	assert.Empty(t, list)
	require.ErrorIs(t, s.RestoreArtifact(ctx, bob, "first"), ErrNotFound)
	_, err = s.DeleteTrashedArtifact(ctx, bob, "first")
	require.ErrorIs(t, err, ErrNotFound)

	// A page left open must not erase what was restored in another tab.
	require.NoError(t, s.RestoreArtifact(ctx, alice, "first"))
	_, err = s.DeleteTrashedArtifact(ctx, alice, "first")
	require.ErrorIs(t, err, ErrNotFound)
	require.ErrorIs(t, s.RestoreArtifact(ctx, alice, "first"), ErrNotFound)
	a, err := s.GetArtifact(ctx, alice, "first")
	require.NoError(t, err)
	require.NotNil(t, a)
}

func TestErasingFromTheTrashLeavesNothing(t *testing.T) {
	for name, erase := range map[string]func(*SQLiteStore) error{
		"delete permanently": func(s *SQLiteStore) error {
			_, err := s.DeleteTrashedArtifact(context.Background(), alice, "app")
			return err
		},
		"purge": func(s *SQLiteStore) error {
			n, err := s.PurgeTrash(context.Background(), time.Now().Add(2*time.Hour))
			if err == nil && n != 1 {
				err = fmt.Errorf("purged %d artifacts", n)
			}
			return err
		},
		"account deletion": func(s *SQLiteStore) error {
			_, err := s.DeleteAccount(context.Background(), alice)
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newTestStore(t)
			putUsedArtifact(t, s, "app")
			require.NoError(t, s.SetUserAdmin(t.Context(), bob, true)) // so alice's account may go
			trash(t, s, alice, "app", time.Now().Add(time.Hour))
			require.NoError(t, erase(s))
			assertErased(t, s, "app")
			pending, err := s.PendingBlobDeletions(t.Context())
			require.NoError(t, err)
			assert.ElementsMatch(t, []string{"blob-app", "second-app", "asset-blob", "live-asset-app"}, pending)
		})
	}
}

func TestPurgeTakesOnlyWhatIsDue(t *testing.T) {
	s := newTestStore(t)
	ctx := t.Context()
	now := time.Now()
	for id, purgeAt := range map[string]time.Time{"past": now.Add(-time.Hour), "now": now, "later": now.Add(time.Minute), "restored": now.Add(-time.Hour)} {
		putOwnedArtifact(t, s, alice, id)
		trash(t, s, alice, id, purgeAt)
	}
	putOwnedArtifact(t, s, alice, "live")
	require.NoError(t, s.RestoreArtifact(ctx, alice, "restored"))

	n, err := s.PurgeTrash(ctx, now)
	require.NoError(t, err)
	assert.Equal(t, 2, n)
	left, err := s.ListTrash(ctx, alice)
	require.NoError(t, err)
	require.Len(t, left, 1)
	assert.Equal(t, "later", left[0].ID)
	live, err := s.ListArtifacts(ctx, ListOptions{OwnerID: alice})
	require.NoError(t, err)
	assert.Len(t, live, 2)
}

func assertErased(t *testing.T, s *SQLiteStore, id string) {
	t.Helper()
	left := rowsOf(t, s, id)
	// Kept on purpose: a public asset URL is never reused for other bytes.
	delete(left, "asset_identities")
	assert.Empty(t, left)
}

// Restoring and purging at once must leave a whole artifact or none of it.
func TestRestoreAndPurgeExcludeEachOther(t *testing.T) {
	s := newTestStore(t)
	ctx := t.Context()
	for i := range 20 {
		id := fmt.Sprint("race-", i)
		putOwnedArtifact(t, s, alice, id)
		before := rowsOf(t, s, id)
		trash(t, s, alice, id, time.Now().Add(-time.Hour))
		var wg sync.WaitGroup
		var restored error
		wg.Go(func() { restored = s.RestoreArtifact(ctx, alice, id) })
		wg.Go(func() {
			_, err := s.PurgeTrash(ctx, time.Now())
			assert.NoError(t, err)
		})
		wg.Wait()
		if restored == nil {
			assert.Equal(t, before, rowsOf(t, s, id))
		} else {
			require.ErrorIs(t, restored, ErrNotFound)
			assertErased(t, s, id)
		}
	}
}

func TestTrashMigration(t *testing.T) {
	registerOriginNormalizationMigration()
	path := newMigratedTo(t, 78)
	db, err := sql.Open("sqlite", path)
	require.NoError(t, err)
	_, err = db.Exec("INSERT INTO artifacts(id, owner_id, title, source_blob_id, tier) VALUES ('old', 1, 'Old', 'body', 1)")
	require.NoError(t, err)
	require.NoError(t, db.Close())

	s, err := OpenSQLite(path)
	require.NoError(t, err)
	t.Cleanup(func() { s.Close() })
	a, err := s.GetArtifact(t.Context(), alice, "old")
	require.NoError(t, err)
	require.NotNil(t, a, "existing artifacts stay in the gallery")
	trash(t, s, alice, "old", time.Now().Add(time.Hour))

	require.NoError(t, goose.DownTo(s.db, "migrations", 78))
	var title string
	require.NoError(t, s.db.QueryRow("SELECT title FROM artifacts WHERE id='old'").Scan(&title))
	require.NoError(t, goose.Up(s.db, "migrations"))
	a, err = s.GetArtifact(t.Context(), alice, "old")
	require.NoError(t, err)
	require.NotNil(t, a, "rolling back returns the trash to the gallery")
}
