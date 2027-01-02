package api

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/momja/Jigsmith/internal/messages"
	"github.com/momja/Jigsmith/internal/statefeed"
	"github.com/momja/Jigsmith/internal/store"
)

// Each heartbeat keeps idle proxies connected and rechecks recipients' grants
// and data mode. Keep its cadence independent of the owner lookup interval.
var stateEventsRecheck = 20 * time.Second

// Ownership is immutable and both data modes select the owner's own rows.
// Owners only need a periodic check for deletion, once a minute (Exh-3rtp).
const ownerRecheckHeartbeats = 3

// stateEventsLifetime is how long one stream stays open before the server ends
// it and the page reconnects, catching up on the new stream's `ready`. The
// recheck above asks whether this viewer may still read the artifact; it does
// not re-authenticate the request, so a stream opened before a sign-out would
// otherwise outlive the session that opened it. Ending streams also keeps a
// server's Close from waiting on pages that are simply still open.
var stateEventsLifetime = 5 * time.Minute

// stateEvents is an open artifact page's notice that its saved data changed
// (Exh-1axc). GET /api/artifacts/:id/state/events.
//
// Each `state` event means "re-read your state": it carries no data, and the
// page answers it with the ordinary GET of the state route through the
// existing frame resync. Keeping the data off this stream means it needs no
// authorization of its own beyond "may this viewer read this state at all",
// checked on subscription and periodically thereafter.
//
// The stream is on the app origin and authenticated like any API read. The
// render origin is untouched: the artifact document still has no network path
// to Jigsmith, and an exported file needs none.
//
// A viewer follows exactly the rows they read: their own in own-data mode, the
// owner's board in shared mode. A recipient on their own rows is never told
// when the owner (or another recipient) saved something.
func (ro *Router) stateEvents(w http.ResponseWriter, r *http.Request) {
	ids := []string{urlParamID(r, "artifactID")}
	canvas := r.Header.Get("X-Jigsmith-Canvas") == "true"
	if canvas {
		for _, id := range r.URL.Query()["also"] {
			if id == "" || len(ids) == 4 || slices.Contains(ids, id) {
				writeError(w, http.StatusBadRequest, messages.Text(requestLocale(r), "server.api.canvas.invalidWindows"))
				return
			}
			ids = append(ids, id)
		}
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		serverError(w, r, "state events", errors.New("response writer cannot stream"))
		return
	}

	// One wake-up drains whichever of the (at most four) views changed.
	// Only an ordinal crosses the wire, never a caller-supplied event name.
	viewer := stateViewer(r)
	wake := make(chan struct{}, 1)
	var watches []*stateWatch
	for i, id := range ids {
		principal, owner, err := ro.stateStore.StatePrincipalAsViewer(r.Context(), viewer, id)
		if errors.Is(err, store.ErrNotFound) {
			continue // Losing one grant must not strand the other views.
		}
		if err != nil {
			serverError(w, r, "state events", err)
			return
		}
		watch := &stateWatch{id: id, principal: principal}
		if len(ids) > 1 {
			watch.suffix = ":" + strconv.Itoa(i)
		}
		watch.state = ro.stateFeed.SubscribeWithWake(id, int64(principal), wake)
		// A recipient of shared rows still has no access to the owner's setup.
		if owner {
			watch.setup = ro.setupFeed.SubscribeWithWake(id, int64(viewer), wake)
		}
		defer watch.close()
		watches = append(watches, watch)
	}
	if len(watches) == 0 {
		writeError(w, http.StatusNotFound, messages.Text(requestLocale(r), "server.api.status.artifactNotFound"))
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if canvas && r.ProtoMajor == 1 {
		release := ro.canvasStreams.acquire(ro.galleryPictureSession(r))
		if release == nil {
			// An additional visible canvas catches up with short requests
			// until a stream becomes available. Never queue a connection.
			w.WriteHeader(http.StatusNoContent)
			return
		}
		defer release()
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	// Catch up with writes between the page's last read and subscription.
	fmt.Fprint(w, "event: ready\ndata: {}\n\n")
	flusher.Flush()

	heartbeat := time.NewTicker(stateEventsRecheck)
	defer heartbeat.Stop()
	var ticks int
	lifetime := time.NewTimer(stateEventsLifetime)
	defer lifetime.Stop()
	for {
		select {
		case <-wake:
			for _, watch := range watches {
				watch.drain(w)
			}
		case <-heartbeat.C:
			ticks++
			remaining := watches[:0]
			var sent bool
			for _, watch := range watches {
				event, err := watch.recheck(ro, r, ticks)
				if err != nil {
					return
				}
				if event != "" {
					watch.send(w, event)
					sent = true
				}
				if event == "gone" {
					watch.close()
					continue
				}
				remaining = append(remaining, watch)
			}
			watches = remaining
			if len(watches) == 0 {
				flusher.Flush()
				return
			}
			if !sent {
				fmt.Fprint(w, ": ping\n\n")
			}
		case <-lifetime.C:
			return
		case <-r.Context().Done():
			return
		}
		flusher.Flush()
	}
}

type stateWatch struct {
	id, suffix   string
	principal    store.ViewerID
	state, setup *statefeed.Subscription
}

func (s *stateWatch) recheck(ro *Router, r *http.Request, ticks int) (string, error) {
	if s.setup != nil && ticks%ownerRecheckHeartbeats != 0 {
		return "", nil // Owners can skip the more frequent recipient checks.
	}
	current, _, err := ro.stateStore.StatePrincipalAsViewer(r.Context(), stateViewer(r), s.id)
	if errors.Is(err, store.ErrNotFound) {
		return "gone", nil
	}
	if err != nil || current == s.principal {
		return "", err
	}
	// A data mode change means this viewer now reads different rows.
	s.principal = current
	s.state.SetPrincipal(int64(current))
	return "state", nil
}

func (s *stateWatch) close() {
	s.state.Close()
	if s.setup != nil {
		s.setup.Close()
	}
}

func (s *stateWatch) send(w http.ResponseWriter, event string) {
	fmt.Fprintf(w, "event: %s%s\ndata: {}\n\n", event, s.suffix)
}

func (s *stateWatch) drain(w http.ResponseWriter) {
	select {
	case <-s.state.C:
		s.send(w, "state")
	default:
	}
	if s.setup != nil {
		select {
		case <-s.setup.C:
			s.send(w, "setup")
		default:
		}
	}
}
