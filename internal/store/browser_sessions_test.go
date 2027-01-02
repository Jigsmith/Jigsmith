package store

import (
	"database/sql"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func sessionHandles(t *testing.T, s *SQLiteStore, userID int64) []string {
	t.Helper()
	sessions, err := s.ListSessions(t.Context(), userID)
	require.NoError(t, err)
	handles := []string{}
	for _, sess := range sessions {
		require.Empty(t, sess.ID, "a list never carries credentials")
		handles = append(handles, sess.Handle)
	}
	return handles
}

func TestSessionsAreListedAndEndedByTheirOwner(t *testing.T) {
	s, owner, other := openReadPoolStore(t)
	ctx := t.Context()
	create := func(id string, user int64, expires time.Duration) string {
		require.NoError(t, s.CreateSession(ctx, &Session{ID: id, UserID: user, ExpiresAt: time.Now().Add(expires), Browser: "Safari", System: "iPhone"}))
		var handle string
		require.NoError(t, s.db.QueryRowContext(ctx, "SELECT handle FROM sessions WHERE id=?", id).Scan(&handle))
		require.Len(t, handle, 32)
		require.NotContains(t, handle, id)
		return handle
	}
	first, err := s.GetSession(ctx, "cookie")
	require.NoError(t, err)
	phone := create("phone", owner.ID, time.Hour)
	tablet := create("tablet", owner.ID, time.Hour)
	create("lapsed", owner.ID, -time.Hour)
	theirs := create("theirs", other.ID, time.Hour)

	require.ElementsMatch(t, []string{first.Handle, phone, tablet}, sessionHandles(t, s, owner.ID), "expired and foreign sessions stay out")

	require.NoError(t, s.EndSession(ctx, owner.ID, theirs))
	require.NoError(t, s.EndSession(ctx, owner.ID, phone))
	_, err = s.GetSession(ctx, "phone")
	require.ErrorIs(t, err, ErrNotFound)

	require.NoError(t, s.EndOtherSessions(ctx, owner.ID, first.Handle))
	require.Equal(t, []string{first.Handle}, sessionHandles(t, s, owner.ID))
	require.Equal(t, []string{theirs}, sessionHandles(t, s, other.ID), "another account is untouched")
}

func TestSessionActivityIsWrittenSparingly(t *testing.T) {
	s, _, _ := openReadPoolStore(t)
	ctx := t.Context()
	get := func() *Session {
		sess, err := s.GetSession(ctx, "cookie")
		require.NoError(t, err)
		return sess
	}
	setActive := func(at time.Time) {
		_, err := s.db.ExecContext(ctx, "UPDATE sessions SET last_active_at=? WHERE id='cookie'", at.UTC().Format(sqlTimeLayout))
		require.NoError(t, err)
	}
	recent := time.Now().Add(-sessionActivityResolution / 2).UTC().Truncate(time.Second)
	setActive(recent)
	require.NoError(t, s.RecordSessionActivity(ctx, get(), "Safari", "Mac"))
	require.Equal(t, recent, get().LastActiveAt)

	setActive(time.Now().Add(-2 * sessionActivityResolution))
	require.NoError(t, s.RecordSessionActivity(ctx, get(), "Safari", "Mac"))
	require.WithinDuration(t, time.Now(), get().LastActiveAt, 5*time.Second)
	require.Equal(t, "Safari", get().Browser)

	// A description is from sign-in. Later requests do not change it.
	setActive(time.Now().Add(-2 * sessionActivityResolution))
	require.NoError(t, s.RecordSessionActivity(ctx, get(), "Firefox", "Linux"))
	require.Equal(t, "Safari", get().Browser)

	// A busy writer delays the request only briefly.
	setActive(time.Now().Add(-2 * sessionActivityResolution))
	stale := get()
	tx, err := s.db.BeginTx(ctx, nil)
	require.NoError(t, err)
	defer tx.Rollback() //nolint:errcheck // only holds the writer
	started := time.Now()
	require.Error(t, s.RecordSessionActivity(ctx, stale, "Safari", "Mac"))
	require.Less(t, time.Since(started), 5*time.Second)
}

func TestBrowserSessionsUpgradeKeepsPeopleSignedIn(t *testing.T) {
	path := newMigratedTo(t, 78)
	db, err := sql.Open("sqlite", path)
	require.NoError(t, err)
	_, err = db.Exec(`INSERT INTO users(id,external_id) VALUES (1,'one');
		INSERT INTO sessions(id,user_id,expires_at) VALUES ('laptop',1,datetime('now','+1 day')),('phone',1,datetime('now','+1 day'))`)
	require.NoError(t, err)
	require.NoError(t, db.Close())

	s, err := OpenSQLite(path)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, s.Close()) })
	handles := sessionHandles(t, s, 1)
	require.Len(t, handles, 2)
	require.NotEqual(t, handles[0], handles[1])
	laptop, err := s.GetSession(t.Context(), "laptop")
	require.NoError(t, err)
	require.Len(t, laptop.Handle, 32)
	require.True(t, laptop.LastActiveAt.IsZero())

	// Its next request fills in what sign-in did not record.
	require.NoError(t, s.RecordSessionActivity(t.Context(), laptop, "Chrome", "Windows"))
	laptop, err = s.GetSession(t.Context(), "laptop")
	require.NoError(t, err)
	require.Equal(t, "Chrome", laptop.Browser)
	require.False(t, laptop.LastActiveAt.IsZero())
}
