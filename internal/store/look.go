package store

import (
	"context"
	"database/sql"
	"errors"
)

// GetLibraryLook resolves an owner's library-default look (mct-4egj).
//
// A missing preference, an empty string and an unrecognized value all fall
// back to the built-in theme. No-login instances can use this setting without
// a users row.
func (s *SQLiteStore) GetLibraryLook(ctx context.Context, ownerID OwnerID) (string, error) {
	var look string
	err := s.reads.QueryRowContext(ctx,
		`SELECT look FROM owner_library_look WHERE owner_id = ?`, int64(ownerID)).Scan(&look)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !ValidLook(look) {
		return "", nil
	}
	return look, nil
}

type sqlExecer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// SetLibraryLook saves an owner's default. An empty string restores inheritance.
func (s *SQLiteStore) SetLibraryLook(ctx context.Context, ownerID OwnerID, look string) error {
	if !ValidLook(look) {
		return ErrInvalidLook
	}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO owner_library_look (owner_id, look) VALUES (?, ?)
		 ON CONFLICT(owner_id) DO UPDATE SET look = excluded.look`,
		int64(ownerID), look)
	return err
}

// SetArtifactLookAndThemeChoices saves a theme chosen for an artifact together
// with the conversation's durable history entry. Either both change or neither
// does, so a failed history write cannot leave a preference whose outcome
// History never sees. An empty look follows the library.
func (s *SQLiteStore) SetArtifactLookAndThemeChoices(ctx context.Context, ownerID OwnerID, artifactID, sessionID, title, look, choices string) error {
	if choices == "" {
		choices = "[]"
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := updateArtifactTx(ctx, tx, int64(ownerID), artifactID, map[string]any{"look": look}); err != nil {
		return err
	}
	if err := setTranscriptThemeChoicesExec(ctx, tx, artifactID, sessionID, title, choices); err != nil {
		return err
	}
	return tx.Commit()
}
