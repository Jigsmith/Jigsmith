-- +goose Up
-- Deleted artifacts wait in a trash before they are erased (Exh-aux9).
-- trashed_at is null for an artifact in the gallery. purge_at is fixed when it
-- is trashed, so a later change of the operator's retention never erases an
-- artifact sooner than its owner was told. Both are Unix seconds.
ALTER TABLE artifacts ADD COLUMN trashed_at INTEGER;
ALTER TABLE artifacts ADD COLUMN purge_at INTEGER;
CREATE INDEX artifacts_trash ON artifacts(owner_id, trashed_at) WHERE trashed_at IS NOT NULL;

-- Every read goes through this view, so the exclusion is written once. Only
-- internal/store/trash.go and the few statements that must see every row name
-- the table itself; trash_guard_test.go holds the store to that.
CREATE VIEW live_artifacts AS SELECT rowid AS rowid, * FROM artifacts WHERE trashed_at IS NULL;

-- +goose Down
-- An older version has no trash: whatever is in it returns to the gallery,
-- along with its shares. Erasing it here would break the promised retention.
DROP VIEW live_artifacts;
DROP INDEX artifacts_trash;
ALTER TABLE artifacts DROP COLUMN purge_at;
ALTER TABLE artifacts DROP COLUMN trashed_at;
