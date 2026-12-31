# Blood compared with HTML

DeepSeek V4.1 Flash (high reasoning, through Pi) built five small artifacts in plain
HTML and again in Blood, on 2026-12-31. Each artifact had one agent per version, with
the same [spec](specs) and the same browser tool ([look.mjs](look.mjs)). The Blood
agents were also given the official Blood skill, the `ui` guide and the `ui` source.
The results are in [artifacts](artifacts), as the agents left them.

**HTML was better on every measure except lines of code.** One run per version and
one model is a small sample; read the sizes of the gaps, not the decimals.

## Correctness

[checks.mjs](checks.mjs) was written from the specs before any artifact existed.
Passed checks:

| | HTML | Blood |
|---|---|---|
| Tip splitter | 8 of 8 | 8 of 8 |
| Task list | 8 of 8 | 8 of 8 |
| Habit week | 8 of 8 | 8 of 8 |
| Spending chart | 8 of 8 | 8 of 8 |
| Game of Life | 9 of 9 | 7 of 9 |
| Total | 41 of 41 | 39 of 41 |

Both failures are one bug: the Blood "Acorn" has nine cells instead of seven. That is
the agent's slip, not Blood's.

Three expectations in the checks were changed after artifacts existed, for both
versions alike: the window became taller (Blood does not expose off-screen content),
text is typed instead of set with Playwright's `fill` (which appends in a Blood
field), and one wait became longer than the runtime's 100 ms text update.

The checks do not cover what every Blood artifact lacks: selectable text, browser
search, and screen reader access to content that is scrolled away.

## Lines to maintain

Lines that are not blank or only a comment ([lines.mjs](lines.mjs)):

| | HTML | HTML without CSS | Blood |
|---|---|---|---|
| Tip splitter | 323 | 199 | 257 |
| Task list | 458 | 231 | 159 |
| Habit week | 470 | 223 | 217 |
| Spending chart | 555 | 322 | 376 |
| Game of Life | 471 | 353 | 288 |
| Total | 2277 | 1328 | 1297 |

Blood needed 43% fewer lines and 28% fewer characters. Nearly all of the gap is CSS:
Blood's controls come styled, while each HTML artifact styles its own. The tip
splitter includes some Blood code whose only purpose is to please Playwright's `fill`.
The shared Blood build tool and runtime are not counted. They are pinned to a pre-alpha
compiler and need upkeep that HTML does not.

## Performance

Medians of five runs in headless Chromium on a 4-core Arm VM, each started on an idle
machine ([measure.mjs](measure.mjs)). Work is main-thread CPU time.

| | File | Ready | Work per interaction | Memory |
|---|---|---|---|---|
| Tip splitter, HTML | 9 KB | 46 ms | 13 ms | 64 MB |
| Tip splitter, Blood | 663 KB | 303 ms | 29 ms | 133 MB |
| Task list with 1000 tasks, HTML | 13 KB | 54 ms | 257 ms | 125 MB |
| Task list with 1000 tasks, Blood | 674 KB | 290 ms | 305 ms | 248 MB |
| Habit week, HTML | 13 KB | 66 ms | 31 ms | 68 MB |
| Habit week, Blood | 673 KB | 330 ms | 157 ms | 158 MB |
| Spending chart, HTML | 16 KB | 59 ms | 39 ms | 83 MB |
| Spending chart, Blood | 687 KB | 306 ms | 71 ms | 167 MB |
| Game of Life, HTML | 12 KB | 48 ms | 15 ms | 79 MB |
| Game of Life, Blood | 655 KB | 294 ms | 96 ms | 152 MB |

An interaction is one click, or two for the spending chart (remove and undo), with
everything that follows, such as animation. A running Game of Life took 4.7 ms per
generation in HTML and 17.1 ms in Blood; both kept about 20 generations a second.

The machine has no GPU, so Blood drew with its Canvas 2D fallback. With WebGPU its
drawing may cost less. File size and the text painted on a 2D canvas stay the same.

## Effort

| | HTML | Blood |
|---|---|---|
| Model turns | 72 | 284 |
| Output tokens | 81,000 | 264,000 |
| Model cost | $0.11 | $0.55 |

Two Blood agents hit the provider's rate limit before writing any code and were
started again; those attempts are not counted. Elapsed time is not compared, because
Blood builds queue for one compiler and the machine was shared.

## Run it again

From `experiments/blood-artifact`, after `npm ci`:

```sh
mkdir -p /tmp/compare/html /tmp/compare/blood
cp benchmark/artifacts/html/*.html /tmp/compare/html/
for name in tip tasks habits spending life; do
  node build.mjs benchmark/artifacts/blood/$name /tmp/compare/blood/$name.html
done
node benchmark/check.mjs /tmp/compare
node benchmark/measure.mjs /tmp/compare
node benchmark/lines.mjs
```
