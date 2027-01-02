package api

import (
	"math/bits"
	"net/http"

	"github.com/momja/Jigsmith/internal/messages"
)

// storageUsageView feeds the desktop gallery rail's storage usage ring.
//
// The ring carries only the numbers a person needs at a glance: bytes held,
// the resolved ceiling, and the whole percentage between them. Settings owns
// the full storage section the ring links to.
type storageUsageView struct {
	Used    string
	Limit   string
	Percent int
	Level   string
	// Href is the Settings storage link, or empty when the instance has no
	// signed-in account section to land on.
	Href string
}

// storageUsagePercent returns the whole percentage of limit used, capped at
// 100 so a lowered ceiling still produces a valid ring. Storage that exceeds
// the ceiling reads as full; the used and limit sizes in the label keep the
// overage visible.
func storageUsagePercent(used, limit int64) int {
	if used <= 0 {
		return 0
	}
	if limit <= 0 || used >= limit {
		return 100
	}
	// used < limit, so the 128-bit product is below limit<<64 and Div64 cannot
	// overflow or panic. Keeping the arithmetic integral avoids a float result
	// such as 28.999999999999996 truncating 290/1000 to 28%.
	hi, lo := bits.Mul64(uint64(used), 100)
	percent, _ := bits.Div64(hi, lo, uint64(limit))
	return int(percent)
}

// storageUsageRing resolves the ring view for the request's owner. A nil view
// means the instance resolves no storage ceiling for this owner: an unlimited
// instance has no fraction to show, so it renders no ring.
func (ro *Router) storageUsageRing(r *http.Request) (*storageUsageView, error) {
	ctx := r.Context()
	ownerID := ownerIDFromCtx(ctx)
	allowance, err := ro.resolveAllowance(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	if allowance.Storage.Unlimited {
		return nil, nil
	}
	used, err := ro.cfg.Store.StorageUsage(ctx, ownerID)
	if err != nil {
		return nil, err
	}
	loc := requestLocale(r)
	percent := storageUsagePercent(used, allowance.Storage.Bytes)
	level := "normal"
	switch {
	case percent >= 100:
		level = "full"
	case percent >= 80:
		level = "high"
	}
	view := &storageUsageView{
		Used:    messages.Bytes(loc, used),
		Limit:   messages.Bytes(loc, allowance.Storage.Bytes),
		Percent: percent,
		Level:   level,
	}
	if ro.loginEnabled() {
		view.Href = "/settings#storage"
	}
	return view, nil
}

// storageUsagePartial serves the ring that the desktop gallery rail swaps in.
// It is a /partials route under the page group: the owner comes from the
// request, never a parameter, and the response carries no credential.
func (ro *Router) storageUsagePartial(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	// Same account-access policy as profilePage: without a login, a public
	// visitor does not get the owner's storage figures or the operator's page
	// credential. Leave the ring slot empty rather than swapping an error into
	// the public gallery.
	if !ro.loginEnabled() && ro.cfg.Public.Enabled && !ro.matchesServiceToken(bearerToken(r)) {
		ro.writeFragment(w, r, "storageUsage", (*storageUsageView)(nil))
		return
	}
	view, err := ro.storageUsageRing(r)
	if err != nil {
		fragmentServerError(w, r, "storage usage ring", err)
		return
	}
	// An empty 200 swaps away a ring the page already holds (for example after
	// enforcement is turned off); a 204 would make htmx skip the swap.
	ro.writeFragment(w, r, "storageUsage", view)
}
