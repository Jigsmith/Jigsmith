# Blood artifacts (experimental)

Write an artifact in [Blood](https://blood-lang.org) with its `ui` package and get
one self-contained HTML file. Jigsmith stores and renders that file like any other
artifact. The server, its image and its tests do not use anything here.

```sh
npm ci
node build.mjs --check my-tool          # type-check, and run app_tests.blood if there is one
node build.mjs my-tool my-tool.html     # build
```

[benchmark](benchmark/README.md) compares five artifacts built both ways. `npm test` checks
the runtime.

Needs Linux, Node 22+, `flock`, and Clang and LLD 19 (`apt install clang-19 lld-19`).
The first build downloads Blood 0.0.29 to `~/.cache/jigsmith/blood` and checks its
SHA-256. It takes a minute or two; later builds take seconds to a minute. Builds
take turns across all checkouts, because each can use over 1 GB of memory.

## Write `my-tool/app.blood`

[examples/counter](examples/counter/app.blood) is a complete artifact. The file is in
`namespace artifact`, may start with `/// title: My tool`, and declares:

| Name | Meaning |
|---|---|
| `enum Msg` | everything a person or a timer can cause |
| `struct Model` | the state, with a default for every field, including `dark: bool` |
| `draw(s: Model, mut v: ui.View<Msg>)` | the page for a state |
| `on(mut s: Model, move msg: Msg, move cmds: ui.Cmds<Msg>) -> ui.Cmds<Msg>` | the change a message makes |
| `save(s: Model) -> str` | the text to keep |
| `restore(mut s: Model, saved: str)` | undoes `save`; empty or damaged text means a fresh start |

The build adds the rest: it keeps `dark` equal to the system color scheme, writes
`save`'s text to the localStorage key `state` as soon as a message changes it, and
calls `restore` at startup and when something else changes that key. `save` runs after
every message, so keep it quick. There is no `main`, and the app
cannot call JavaScript or the network.

Things to know:

- Pass `.Dark` or `.Light` to `ui.kit` controls from `s.dark`. Plain `v.button` and an
  unstyled `v.field` are always dark.
- `v.on_click` makes a box clickable. `v.scroll` is the only thing that scrolls.
- `cmds.after(std.time.millis(50), .Tick)` sends a message later.
- `v.canvas` draws at most 256 strokes; use `v.rect` or several canvases for more.
  Blood's browser host does not draw triangles, icons or images at all.
- Text widths are estimates. The page narrows text that would not fit its box.

## Limits

- Text is painted on a canvas. Controls have real accessible elements, and other
  visible text is copied to a hidden element, but people cannot select it or find it
  with the browser's search, and off-screen content is not exposed.
- A swipe scrolls, but stops when the finger lifts.
- Setting a field from a script, as Playwright's `fill` does, adds to its text instead
  of replacing it.
- Each file carries the whole ui runtime, about 660 KB.
- Blood is pre-alpha and its ABI changes. The version is pinned, and the build edits
  a few lines of its browser host; it stops if they no longer match.

`wrapper/frame.blood` is adapted from Blood, and a built artifact contains Blood's
runtime. Both are under the [MIT license](wrapper/LICENSE), © Anomaly; the build copies
the license into each artifact.
