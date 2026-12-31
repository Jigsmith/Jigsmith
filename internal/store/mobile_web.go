package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// MobileWebSessionTTL bounds one web view's sign-in. The app asks for a new
// one while it is in use, so this only limits a copy left behind.
const MobileWebSessionTTL = 24 * time.Hour

// MobileWebSession is a credential for the web view of a connected device.
type MobileWebSession struct {
	Token   string
	Expires time.Time
}

// CreateMobileWebSession issues a web view credential for an authenticated
// device. It never outlives the device.
func (s *SQLiteStore) CreateMobileWebSession(ctx context.Context, id MobileIdentity) (MobileWebSession, error) {
	session := MobileWebSession{Token: newMobileSecret("web")}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return session, err
	}
	defer func() { _ = tx.Rollback() }()
	now := time.Now()
	if _, err = tx.ExecContext(ctx, "DELETE FROM mobile_web_sessions WHERE expires<=?", now.Unix()); err != nil {
		return session, err
	}
	var expires int64
	err = tx.QueryRowContext(ctx, `INSERT INTO mobile_web_sessions(digest,device_id,expires)
 SELECT ?,d.id,min(?,d.expires) FROM mobile_devices d WHERE d.id=? AND d.owner_id=? AND `+liveMobileDevice+` RETURNING expires`,
		mobileDigest(session.Token), now.Add(MobileWebSessionTTL).Unix(), id.DeviceID, id.OwnerID).Scan(&expires)
	if errors.Is(err, sql.ErrNoRows) {
		return session, ErrMobileDenied
	}
	if err != nil {
		return session, err
	}
	session.Expires = time.Unix(expires, 0)
	return session, tx.Commit()
}

// AuthenticateMobileWeb resolves a web view credential to its live device.
func (s *SQLiteStore) AuthenticateMobileWeb(ctx context.Context, issuer, token string) (owner int64, device string, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT d.owner_id,d.id FROM mobile_web_sessions w JOIN mobile_devices d ON w.device_id=d.id
 WHERE w.digest=? AND w.expires>unixepoch() AND d.issuer=? AND `+liveMobileDevice, mobileDigest(token), issuer).Scan(&owner, &device)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrMobileDenied
	}
	return owner, device, err
}
