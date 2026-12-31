# Experimental Blood UI artifacts

Build a single Blood view locally and give Jigsmith the resulting HTML as the
artifact body. Keep the `.blood` source for edits. The HTML includes the
WebAssembly module, the upstream `ui.web` browser host and the WebGPU shader.
It works offline and uses the existing HTML sandbox. The server never invokes
a compiler. Use only trusted local source and toolchains.

## Build on Linux

Use the [Blood 0.0.29 release](https://github.com/anomalyco/blood/releases/tag/v0.0.29)
for your architecture. Verify its archive against the release checksums,
extract the whole distribution, then add its directory to PATH. You also need
a writable checkout of that same tag, Bash, rsync, flock, Clang with WebAssembly
support, wasm-ld, Node 24 and npm. The release binary alone lacks the browser
host and preview build script.

```sh
git clone --depth 1 --branch v0.0.29 https://github.com/anomalyco/blood.git ../blood
export BLOOD_SRC="$(cd ../blood && pwd)"
npm ci --prefix web/editor
node scripts/build-blood.mjs examples/blood/apps/order.blood /tmp/order.html
make blood-examples
```

Set `BLOOD` to an absolute compiler path if needed. The first build loads a
compiler store under `$BLOOD_SRC/.blood/ui-preview` and can take several minutes.
The upstream script caches the last eight modules. Use a dedicated checkout
and avoid running the upstream preview script concurrently with this builder.

Open `/tmp/order.html` in a recent browser, or paste its contents into a new
HTML artifact. The five generated files go in `bin/blood/`. Changes to the
original view take effect after rebuilding and replacing the artifact body.
The examples keep state in memory. They do not save it across reloads.

## Write another view

Use the [Blood skill](https://github.com/anomalyco/blood/blob/v0.0.29/skills/blood/SKILL.md)
from the release at `share/skill/SKILL.md` and the
[upstream view contract](https://github.com/anomalyco/blood/tree/v0.0.29/tools/ui-preview).
Start with [the thermostat](apps/temp.blood). In `namespace preview`, supply
a default model, message type, `draw` and `on`. Declare controls with stable
keys. The upstream frame owns the entry points and event loop. The browser
needs WebAssembly SIMD, Canvas 2D and gzip DecompressionStream. WebGPU is optional.

## Reproduce the comparison

After building all five views, install the repository's browser test dependencies.

```sh
npm ci --prefix e2e
(cd e2e && npx --no-install playwright install chromium)
node examples/blood/compare.mjs > /tmp/blood-results.json
make build
(cd e2e && npx --no-install playwright test --config blood.config.ts)
```

The comparison reads local files and fails on an incorrect state, out-of-bounds
control, script error or external request. Set `SCREENSHOTS` to a directory
outside the checkout for initial views. The separate Playwright suite creates
the compiled artifacts on a disposable Jigsmith instance and exercises keyboard
input in the sandbox. No production credentials are needed.

For the same correctness checks in Firefox or WebKit, install that browser
with Playwright, then set `BROWSER=firefox` or `BROWSER=webkit` when running
`compare.mjs`. Only Chromium collects timing samples.

## What the measurements cover

Five DeepSeek V4.1 Flash Fast agents wrote standalone HTML/CSS/JavaScript
apps. Five fresh agents then wrote Blood views from the same functional briefs,
using the release's Blood skill. Each got the same two target sizes and button
labels. Layout and styling were up to the agent, so the two versions need not
look alike. The comparison is about these implementations, including the cost
of the framework and design choices.

- [State checks](cases.mjs) cover initial values, transitions, boundary cases,
  reset and undo. The test clicks the center of each control at 360×480 and
  640×480. It checks rendered DOM text or the current canvas draw calls, plus
  a change and reset through the same click path used in the benchmark.
  Draw calls alone cannot prove that text is legible. Inspect the screenshots
  after changing fonts, layout or the host.
- Startup runs from local file navigation to a parsed document with a button.
  The benchmark alternates which version loads first, discards a warm-up pair,
  and reports medians across eleven loads per implementation at 640×480.
  This includes decoding and initializing Wasm. It excludes network transfer.
- Each load times 50 pairs of a state-changing click and a reset, with a layout
  read after every click. The number is the median of eleven per-click averages.
  It measures synchronous work, including canvas drawing commands and DOM layout.
  It excludes input delivery and presentation of the next frame.
- Maintained source counts nonblank lines including comments, markup, CSS and
  application logic. Physical lines and source bytes help check sensitivity to
  formatting. CSS is broken out because Blood supplies component defaults.
  The shared builder, third-party code, generated HTML and tests are excluded
  from per-app counts. File sizes include everything shipped to the browser.

The builder uses the pinned host and changes its two canvas text draws in
a temporary copy. Blood estimates widths before the browser selects the system
font. Passing the run width to Canvas prevents a wider font from clipping
trailing digits, at the cost of condensing text that exceeds its box.

## Results

On this set of small, button-driven tools, HTML loaded faster and handled
updates faster in every pair. Blood used fewer lines in every pair, though
three of the five Blood source files were larger in bytes. Keep HTML as the
default for these workloads. Blood is worth trying when the same UI logic
already exists as a Blood view.

Each cell lists **HTML / Blood**. Timings are medians in Chromium 156.0.8078.4
on shared Linux arm64 hardware. The machine was busy and timings varied across
loads. These measurements compare the complete implementations, including
their different rendering paths, and do not isolate language execution speed.

| App | Nonblank lines | Source bytes | Standalone bytes | Startup ms | Update µs |
| --- | ---: | ---: | ---: | ---: | ---: |
| Match score | 247 / 114 | 6,766 / 4,033 | 6,766 / 618,019 | 60.4 / 188.0 | 542 / 1,871 |
| Café order | 177 / 121 | 5,059 / 5,228 | 5,059 / 618,171 | 81.7 / 276.4 | 632 / 4,513 |
| Thermostat | 186 / 91 | 5,108 / 3,668 | 5,108 / 614,806 | 40.0 / 149.0 | 164 / 1,559 |
| Arithmetic quiz | 206 / 145 | 5,590 / 5,977 | 5,590 / 619,830 | 45.4 / 169.8 | 261 / 1,743 |
| Warehouse | 226 / 114 | 6,219 / 6,943 | 6,219 / 620,367 | 74.8 / 190.9 | 893 / 3,665 |

The five HTML files total 1,042 nonblank lines, including 694 lines of CSS.
The five Blood views total 585, a 44% reduction. Counting the 86 nonblank
lines of the shared builder once brings Blood to 671. The sources total
28,742 and 25,849 bytes respectively, a 10% reduction before the builder.
Blood often puts several style properties on one line. The smaller line
count alone does not establish lower maintenance effort.

Each implementation passed 122 state checkpoints and 20 synthetic click
probes per engine in Chromium 156, Firefox 157 and WebKit 27.2. All five
compiled tools also passed the Chromium keyboard tests in Jigsmith.
These are final results after correcting an invalid quiz color literal,
switching four quiz controls to the styled button API and fixing clipped
canvas labels in the shared host. The briefs specified behavior, not identical
appearance or full accessibility parity. Canvas text is harder to select
and inspect than DOM text, and the Blood controls are often smaller.
