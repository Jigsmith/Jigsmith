# Browser regression tests

Playwright runs in post-merge CI against its own built Jigsmith server and scratch
data. Run it locally when changing covered frontend behavior or investigating a CI
failure. It is deliberately separate from ordinary `make test`, asset builds,
and application startup. Node 24 and the Go version in `go.mod` are required.

## First run

From the repository root:

```sh
make build
npm ci --prefix e2e
cd e2e
npx --no-install playwright install --with-deps chromium
cd ..
make e2e
```

The install command may need administrator access for Linux system libraries.
Once they are installed, `npx --no-install playwright install chromium` is enough
to fetch a missing browser. This workspace pins the browser through its locked
Playwright version. Node/test dependencies never enter the production assets.

After changing server code or embedded frontend assets, run `make build` again
before testing. `make e2e` uses `bin/server`; it does not build implicitly.
`make e2e-ui` starts Playwright's interactive test UI with the same isolated app.

## Isolation and fixtures

The launcher reserves loopback ports 18080 (app) and 18081 (render) and refuses
occupied ports. It never attaches to a running developer server. Distinct ports
are real browser origins; this configuration does not claim cookie host
isolation. Each run gets fresh SQLite/filesystem data under the system temp
directory. The launcher stops the app and removes that directory on exit.
It supplies only its fixture environment, so deployment OIDC, S3, public-mode,
agent, and credential settings cannot leak into the run. The optional Pi binary
is unavailable to the app. No deployed services or repository secrets are used.

Fixtures log in through the normal local-login endpoint as the fresh server's
default admin, then create artifacts through a dedicated bearer-authenticated
API client. Browser requests use their normal session cookie, never a global
Authorization header. Unique artifacts are cleaned through the API. The state
test verifies the rendered iframe, persisted API state, reload, and a fresh
owner context without copied browser storage.

## Failures and CI

Open `e2e/playwright-report/index.html` using `npm run report --prefix e2e`.
Traces and screenshots live under `e2e/test-results/`; inspect a trace with:

```sh
cd e2e
npx --no-install playwright show-trace test-results/<failed-test>/trace.zip
```

Server startup/runtime output is in `e2e/artifacts/server.log`. Missing build,
browser, occupied port, zero discovered tests, and failing assertions fail the
run. CI forbids focused tests. One worker and zero retries keep the first
failure visible; `retain-on-failure` preserves its trace. App startup and test
execution have bounded timeouts.

GitHub Actions reports **Browser regression** on pushes to `main` (including
merged changes) and manual dispatch on GitHub-hosted Ubuntu 24.04. It does not
run automatically for PRs or merge-queue events and is not an approval or merge
requirement. Browser integration runs take too long to require on every MR.

Automatic runs whose entire diff is confined to `.tickets/` report success
without installing tools, building, or running tests. Mixed changes run the full
suite; manual dispatch always runs it. New pushes do not cancel earlier browser
runs, so each merged result can finish. Push comparisons cover the complete
change, and renames into or out of `.tickets/` check both paths. An unavailable
comparison base runs the tests; a failed comparison fails the job.

For other changes, it installs Chromium, builds assets/server, runs Go tests
(including the gallery Node suite), verifies the existing Stimulus Chromium
tests passed rather than skipped, then runs Playwright. Missing optional S3/Pi
integrations remain outside this suite. Failures remain failed checks; they are
not converted into success to avoid blocking merges. Failure artifacts retain
reports, traces, screenshots, app logs, and Go JSON results for 14 days. Browser
binaries are not cached; only dependency downloads are cached.

A separate **Go and Node tests** workflow preserves non-browser validation on
PRs targeting `main` and merge-queue events. It runs `go test -short -count=1 ./...`
(including gallery Node tests); short mode skips Chromium integration tests even
when a browser is installed. Post-merge browser CI omits `-short` and verifies
those component tests ran. Ticket-only PR/merge-queue changes skip this workload
as well. The existing **Migration versions** merge requirement
is unchanged.
Repository branch protection and rulesets must not require **Browser regression**,
since PRs no longer report that status. Local Playwright execution remains
explicit through `make e2e` or `make e2e-ui`.

For concurrent worktrees, set `JIGSMITH_E2E_APP_PORT` and
`JIGSMITH_E2E_RENDER_PORT` to a distinct pair in the test command. The attribution
suite uses both Chromium and WebKit (`playwright install --with-deps chromium
webkit`), an explicit third-party embed origin, and writes review images and
measurements outside the checkout:

```sh
JIGSMITH_E2E_APP_PORT=18380 JIGSMITH_E2E_RENDER_PORT=18381 npm test --prefix e2e -- --config attribution.config.ts
```

Attribution runs use a fixed third-party embed port, 18382. They cannot run
concurrently with another attribution run even with distinct app/render ports.
The configurable app/render port guidance above applies to the default suite.


The dedicated attribution suite is local-only evidence. The default Playwright
config excludes it, and neither **Go and Node tests** nor post-merge
**Browser regression** runs that dedicated two-engine config. Passing Go/Node
CI does not establish attribution browser coverage. Its download and confirm
regressions compare hidden and shown modes in both engines; the negative
download observation is bounded to 1.5 seconds. The Chromium clipboard permission
grant case alone skips WebKit because that Playwright grant is unsupported;
WebKit's native clipboard write behavior has its own two-mode assertion.
On macOS the WebKit keyboard checks use [Option-Tab](https://support.apple.com/guide/safari/keyboard-shortcuts-and-gestures-cpsh003/mac)
and Shift-Option-Tab to include links and buttons. Ordinary Tab can skip
these controls. No changes to system preferences are needed.

Navigation coverage compares persisted link approval on/off, attribution
shown/hidden, direct/third-party embeds and `_self`/`_blank` in both engines.
Fresh-context tests prove activation is false before rejecting forged child
requests; reusing a page after a click is not an activation reset in Chromium.
Other cases reject credential-bearing/unsafe URLs and unrelated opaque frames,
and explicitly establish that an approved child can request a URL during live
activation without attesting a particular anchor. `_blank` becomes same-context
for shown shares, while hidden shares keep native behavior.

Click-order regressions cover inline preventDefault/return false, document/window
bubble cancellation, handlers installed during a click, ordinary propagation
stops, canceled immediate stops, and deferred positive navigation in both engines.
Painted SVG anchors exercise href, xlink:href, href precedence and fragments.
Modifier/untrusted/credential-bearing clicks are refused while subsequent real
approved clicks still navigate. Tail delivery can be suppressed by artifact code;
those bypasses retain native sandbox/CSP behavior, as documented in security.md.

### Gallery paint comparison

The gallery tests compare images to live frames in light and dark themes
and check that distant previews wait for scrolling. Run them in both
Chromium and Firefox after `make build` with

```sh
cd e2e
npx --no-install playwright install chromium firefox webkit
npm test -- --config gallery.config.ts
cd ..
```

The default suite uses Chromium. The gallery suite also runs in Firefox
and runs the `@picture` tests in WebKit. Chromium sends native touch input
for the pull gesture. Firefox and WebKit exercise the handlers using DOM events.

Build the baseline and candidate separately with `make build`. Run
`node e2e/server.mjs` in the candidate checkout and
`JIGSMITH_E2E_APP_PORT=18180 JIGSMITH_E2E_RENDER_PORT=18181 node e2e/server.mjs`
in the baseline checkout. Use fresh, empty fixture servers exclusively.
From the candidate checkout run

```sh
BASELINE_PORT=18180 node e2e/gallery-paint.mjs static
BASELINE_PORT=18180 node e2e/gallery-paint.mjs mixed
BASELINE_PORT=18180 node e2e/gallery-paint.mjs live
BASELINE_PORT=18180 node e2e/gallery-paint.mjs saved
BASELINE_PORT=18180 GALLERY_PATH=/ node e2e/gallery-paint.mjs themed-static
BASELINE_PORT=18180 GALLERY_NAVIGATION=warm GALLERY_PATH=/ node e2e/gallery-paint.mjs themed
BASELINE_PORT=18180 node e2e/gallery-paint.mjs legacy
BASELINE_PORT=18180 node e2e/gallery-paint.mjs fragment
```

The benchmark uses Search by default. Set `GALLERY_PATH=/` to star the fixtures
and measure the Starred home page. It creates 24 artifacts per server, warms
both pages once, alternates build order for 11 navigations and deletes its
artifacts. Set `RUNS=21` to collect 21 navigations per build. Each visit opens
a fresh tab in the same authenticated browser context, with the resource cache
still warm. The default clears picture storage between samples. Use
`GALLERY_NAVIGATION=warm` to keep encrypted pictures between fresh tabs
and give the background writes time to finish. The output reports the
number of previous pictures at first paint and the time until all visible
pictures have been replaced. For the scripted samples that opt in, the
candidate must receive both the health report and the author's completion
signal. To compare with the version that already supports unthemed images,
use `themed` for Run Log with saved values and `themed-static` for Mortgage
Calculator. Both add a portable theme wrapper and use theme colors. The
other comparisons assume a baseline that uses frames for every card. Run with
`GALLERY_NAVIGATION=repeat` to stress the same tab
by navigating away and immediately returning after each measurement. Rapid
reloads can accumulate SVG documents between browser garbage collections.
Neither mode forces collection or includes tab setup in the measurement.

Use `GALLERY_NAVIGATION=return` to time a return within one gallery document.
This waits for the initial pictures, switches to Activity and times activation
of the original space through the fresh server listing and visible previews.
It checks that the document stayed in place and counts render requests for
the visible cards. The baseline reloads them all. The candidate reuses unthemed
static images and reloads themed images and every visible dynamic frame.
The `legacy` workload removes the completion signal from Run Log.
The `fragment` workload removes the doctype from Mortgage Calculator to
match its earlier markup. Both builds receive identical inputs and must
render every visible frame in each control. There is no new page-level
first contentful paint on this path.

Use `GALLERY_NAVIGATION=scroll` to scroll all the cards out of view and
time the scroll back to the top. The benchmark checks for a new access
request for each visible card, including reused pictures.

```sh
BASELINE_PORT=18180 RUNS=21 GALLERY_NAVIGATION=return GALLERY_HEIGHT=910 node e2e/gallery-paint.mjs mixed
BASELINE_PORT=18180 RUNS=21 GALLERY_NAVIGATION=scroll GALLERY_HEIGHT=910 node e2e/gallery-paint.mjs saved
```

The benchmark uses the mortgage calculator for static cards and Run Log for live cards, half
of each in mixed mode. The `saved` workload cycles through all four sample
glances, including Marathon Plan and Reading List, with the repository's
sample values and relative dates. At 1280×800 it reports navigation through the next
animation frame after all visible glances decode or signal readiness, plus
the browser's first contentful paint separately. This estimates visible
completion, including partially visible cards. Set `GALLERY_HEIGHT=910` to
fit all 16 visible previews. This does not measure physical
display scanout. Set `SCREENSHOTS` to an existing directory outside the
checkout to save the warmup views.
