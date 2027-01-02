-- +goose Up
-- What Settings shows about each signed-in browser (Exh-n0cb).
--
-- `id` is the cookie credential, so it never leaves the server. `handle` names
-- a row to its owner instead, and grants nothing. `browser` and `system` are
-- names we chose ("Safari", "iPhone"), not the User-Agent header. Sessions from
-- before this migration are described the next time their browser is used; until
-- then `last_active_at` is NULL.
ALTER TABLE sessions ADD COLUMN handle TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN browser TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN system TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN last_active_at DATETIME;
UPDATE sessions SET handle = lower(hex(randomblob(16)));

-- +goose Down
ALTER TABLE sessions DROP COLUMN last_active_at;
ALTER TABLE sessions DROP COLUMN system;
ALTER TABLE sessions DROP COLUMN browser;
ALTER TABLE sessions DROP COLUMN handle;
