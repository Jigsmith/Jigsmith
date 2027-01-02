package agent

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/momja/Jigsmith/internal/agentscope"
)

// ErrDeviceEnded refuses work for a device that was signed out as it began.
var ErrDeviceEnded = errors.New("that device is signed out")

type pageDeviceKey struct{}

// WithPageDevice names the device whose web view sent this request, or "" for
// a browser. A session that takes the request then ends when that device is
// signed out, whoever started the conversation.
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

// claim records that a page of device asks grant's session for work, or refuses
// it if that device, or another the session works for, has signed out. An empty
// device is a browser. The session keeps every device that asked: it may still
// be answering one when another writes, and Pi does not always say which
// messages it took.
func (d *deviceClaims) claim(grant *agentscope.Grant, device string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, held := range append(grant.Devices(), device) {
		if _, gone := d.gone[held]; gone {
			return ErrDeviceEnded
		}
	}
	grant.AddPage(device)
	return nil
}

// claimFor claims the session for the device that sent ctx's request. Call it
// before the request saves or changes anything. Signing out later stops the
// session, so nothing has to check the device again.
func (s *Session) claimFor(ctx context.Context) error {
	device, _ := ctx.Value(pageDeviceKey{}).(string)
	return s.mgr.devices.claim(s.grant, device)
}
