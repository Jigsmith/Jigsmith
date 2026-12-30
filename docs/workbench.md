# Workbench experiment

Build Jigsmith normally and open `/workbench` after signing in. This is an
alternate view of the current library. It uses the same accounts, grants,
search, stars, widget sandboxes and artifact runner as the standard gallery.
No fixture data is installed. The usual home page is unchanged.

## Try it

- Swipe to browse. Tap once to stop a moving page. Grab a grip immediately,
  or hold a card for 260 ms to lift it. Move near an edge to carry it to
  another row. The outlined slot shows where it will land. A second finger
  cancels the move and starts a pinch.
- Pinch around an artifact, or use Ctrl/Command + wheel. Fit all picks the
  column count that gives each artifact the most space. Tap the percentage
  to restore the normal layout.
- Tab to a title and use Alt + arrows to rearrange it, Enter to open it,
  or Escape to abandon a drag. Undo and redo apply to moves in this view.
- Each page holds up to 24 artifacts. The browser stores ordered IDs per
  login, page and filter. Search results are temporary. The server remains
  authoritative for membership and stars. The Home button in the artifact
  runner returns to the workbench. Browser Back restores your place after
  checking access. Rotation keeps the nearest artifact in view, and Fit all
  recalculates the best arrangement for the new screen.

## What runs per frame

`web/gallery/workbench-world.js` owns positions, velocities, gesture
arbitration, the camera and history. It has no DOM or networking dependencies.
The held card follows the pointer directly. Springs move the neighbors and
settle the drop. The integrator subdivides elapsed time into steps of at most
1/120 s and discards elapsed time beyond 50 ms after a stall. Once a
position is within a tenth of a screen pixel and moving slower than
1.6 pixels per second, it snaps to its destination. The last step
paints the final position without scheduling a redundant frame.

`web/gallery/workbench.js` queues inputs and completions. A frame drains
the queue, advances the world, then projects it onto retained elements.
The browser keeps native links, buttons and isolated preview documents.
Moving the camera writes a single parent transform. Only the lifted card
tilts. At rest no simulation frame is scheduled. Live artifacts can still
do work on their own.

The preview observer watches the clipping surface with a 160 px vertical
margin. At most eight preview frames are mounted at once. A captured image
frees a slot. Waiting cards show initials, and hovering or focusing one
prioritizes its preview. Fit all uses titles and releases live frames on
pages with more than ten cards, even on wide monitors. Zooming in brings
previews back. Filtering can keep a mounted preview when the new server
response authorizes the same viewer-specific preview key. The standard
gallery keeps its original viewport and margin with no new limit.

## Verification

Run `node --test web/gallery/workbench-world.test.mjs` for deterministic
gesture and settling checks. Run `go test ./internal/api -run TestWorkbench`
after building the assets. For the browser journeys, follow
[the browser test setup](../e2e/README.md), rebuild the server, and run
`npx --no-install playwright test workbench.spec.ts` in `e2e/`. The suite
checks a real artifact launch, saved order and star changes, then drives a
27-artifact library with touch input and checks that the loop sleeps. It also
checks login changes, slow previews, touch activation after a resize, browser
Back, keyboard focus while zoomed and access to the last row in landscape.
It checks for zero live previews in a large overview at both 390 and 1920
pixels wide, then watches the peak count during zoom, pan and keyboard
navigation. These checks measure work the page schedules, independently
of a particular machine's frame rate.
