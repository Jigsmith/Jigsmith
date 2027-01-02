-- +goose Up
-- Exh-wkq7: collections never shipped. No client could create one, so only
-- direct API calls ever wrote these tables. 001 and 041 stay, since shipped
-- databases have applied them; this removes what they created.
DROP TABLE IF EXISTS artifact_collections;
DROP TABLE IF EXISTS collections;

-- +goose Down
-- Builds before 082 query these tables, so a rollback needs them, empty.
CREATE TABLE IF NOT EXISTS collections (
    id       TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL DEFAULT 1,
    name     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact_collections (
    artifact_id   TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    PRIMARY KEY (artifact_id, collection_id)
);
CREATE INDEX IF NOT EXISTS artifact_collections_by_collection ON artifact_collections(collection_id, artifact_id);
