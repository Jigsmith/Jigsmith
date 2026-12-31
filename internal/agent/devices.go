package agent

import (
	"context"
	"errors"
	"sync"
	"time"
)

// ErrDeviceEnded refuses work for a device that was signed out as it began.
var ErrDeviceEnded = errors.New("that device is signed out")

type pageDeviceKey struct{}

// WithPageDevice names the device whose web view sent this request, or "" for
// a browser. Work the request starts then ends when that device is signed out,
// whoever started the conversation.
func WithPageDevice(ctx context.Context, device string) context.Context {
	return context.WithValue(ctx, pageDeviceKey{}, device)
}

// deviceClaims orders work starting for a device against that device's
// sign-out: either CloseDevice finds the work, or the work is refused. mu
// can be taken with a session's lock held, never the other way round.
type deviceClaims struct {
	mu   sync.Mutex
	gone map[string]time.Time
}

// goneFor is longer than a request can stay in flight after its device was
// checked. Later requests fail to authenticate.
const goneFor = time.Hour

func (d *deviceClaims) end(device string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.gone == nil {
		d.gone = map[string]time.Time{}
	}
	for old, at := range d.gone {
		if time.Since(at) > goneFor {
			delete(d.gone, old)
		}
	}
	d.gone[device] = time.Now()
}

func (d *deviceClaims) ended(device string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.endedLocked(device)
}

func (d *deviceClaims) endedLocked(device string) bool {
	_, gone := d.gone[device]
	return gone
}

// claimFor makes the device that sent ctx's request the one whose sign-out ends
// this session's work. Call it as the request is written to Pi, and call undo
// if Pi did not take it: the turn then still belongs to whoever had it.
func (s *Session) claimFor(ctx context.Context) (undo func(), err error) {
	d := &s.mgr.devices
	d.mu.Lock()
	defer d.mu.Unlock()
	restore := func() {}
	if device, page := ctx.Value(pageDeviceKey{}).(string); page {
		previous := s.grant.SetPage(device)
		restore = func() { s.grant.SetPage(previous) }
	}
	if d.endedLocked(s.grant.Device()) {
		restore()
		return func() {}, ErrDeviceEnded
	}
	s.deviceClaim++
	claim := s.deviceClaim
	return func() {
		d.mu.Lock()
		defer d.mu.Unlock()
		if s.deviceClaim != claim { // someone has claimed the session since
			return
		}
		restore()
		if d.endedLocked(s.grant.Device()) { // CloseDevice missed that this was its turn
			go s.kill()
		}
	}, nil
}
