package store

import (
	"context"
	"time"
)

// sessionActivityResolution is how stale last_active_at may get before a
// request rewrites it, so ordinary page loads stay reads.
const sessionActivityResolution = 5 * time.Minute

// sessionActivityWait bounds how long a request waits for the writer to record
// activity. The time is for the owner's list, so a page never queues behind a
// long write for it; the next request tries again.
const sessionActivityWait = 250 * time.Millisecond

// RecordSessionActivity notes that sess, as GetSession returned it, is in use.
// It writes at most once per sessionActivityResolution. browser and system
// describe a session that has no description yet, from before migration 081.
func (s *SQLiteStore) RecordSessionActivity(ctx context.Context, sess *Session, browser, system string) error {
	now := time.Now().UTC()
	if now.Sub(sess.LastActiveAt) < sessionActivityResolution {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, sessionActivityWait)
	defer cancel()
	// Requests arrive together, so the first one's write satisfies the rest.
	_, err := s.db.ExecContext(ctx, `UPDATE sessions SET last_active_at = ?1,
           browser = CASE WHEN browser = '' AND system = '' THEN ?2 ELSE browser END,
           system = CASE WHEN browser = '' AND system = '' THEN ?3 ELSE system END
         WHERE id = ?4 AND (last_active_at IS NULL OR last_active_at < ?5)`,
		now.Format(sqlTimeLayout), browser, system, sess.ID,
		now.Add(-sessionActivityResolution).Format(sqlTimeLayout))
	return err
}

// ListSessions returns a user's live sessions, most recently active first.
// Their IDs are left empty: a list has no use for the credentials.
func (s *SQLiteStore) ListSessions(ctx context.Context, userID int64) ([]Session, error) {
	rows, err := s.reads.QueryContext(ctx,
		`SELECT handle, user_id, browser, system, created_at, expires_at, last_active_at FROM sessions
         WHERE user_id = ? AND expires_at > datetime('now')
         ORDER BY COALESCE(last_active_at, created_at) DESC, created_at DESC, handle`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var sessions []Session
	for rows.Next() {
		var sess Session
		var created, expires, active any
		if err := rows.Scan(&sess.Handle, &sess.UserID, &sess.Browser, &sess.System, &created, &expires, &active); err != nil {
			return nil, err
		}
		sess.CreatedAt, sess.ExpiresAt, sess.LastActiveAt = anyToTime(created), anyToTime(expires), anyToTime(active)
		sessions = append(sessions, sess)
	}
	return sessions, rows.Err()
}

// EndSession revokes the user's session with this handle. An unknown handle,
// including another user's, is not an error: the session is not signed in.
func (s *SQLiteStore) EndSession(ctx context.Context, userID int64, handle string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM sessions WHERE user_id = ? AND handle = ?", userID, handle)
	return err
}

// EndOtherSessions revokes every session of the user except keep.
func (s *SQLiteStore) EndOtherSessions(ctx context.Context, userID int64, keep string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM sessions WHERE user_id = ? AND handle <> ?", userID, keep)
	return err
}
