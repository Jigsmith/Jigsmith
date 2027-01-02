-- +goose Up
-- The iPhone app shows the gallery and artifact pages in a web view. Each row
-- is a cookie for that view. It belongs to a device, so revoking the device,
-- signing out or disabling the account ends it too.
CREATE TABLE mobile_web_sessions (
    digest BLOB PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES mobile_devices(id) ON DELETE CASCADE,
    expires INTEGER NOT NULL
);
CREATE INDEX mobile_web_sessions_device ON mobile_web_sessions(device_id);

-- +goose Down
DROP TABLE mobile_web_sessions;
