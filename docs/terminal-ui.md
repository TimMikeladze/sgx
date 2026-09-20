# Terminal UI

`src/render/term.ts` is the one place that knows about ANSI, TTYs and box-drawing glyphs. Every
other renderer imports from it; nothing else writes escape codes.

## Rules

- **Colour is a capability, not a choice.** `color()` is on only when stdout is a TTY, `NO_COLOR`
  is unset, `TERM` is not `dumb`, and `--json` is not in play. `FORCE_COLOR=1` overrides the TTY
  test (for demos and recordings). Off, every helper returns the plain string, so golden tests
  compare text.
- **Animations live on stderr.** stdout stays a clean pipe: `sgx impact … | jq` never sees a
  spinner frame. A non-TTY spinner is a silent no-op — no frame spam in CI logs.
- **Nothing is drawn for the first 120ms.** Work that finishes fast never flashes a frame, so a
  40ms `sgx find` looks exactly as it did before.
- **One glyph vocabulary, and it is the graph's.** Tree connectors (`├ └ │`), edge glyphs
  (`─▶` call, `⇢▶` import, `─△` extends, `⋯▶` inferred) and the loading animation all draw the
  same nodes and edges, so a wait looks like the thing being built.

## Pieces

| Helper | What it does |
| --- | --- |
| `color()` / `paint` | capability probe, and `dim`/`bold`/`cyan`/… that fall back to plain text |
| `graphFrames(art)` | every frame of a breadth-first walk over `art` — a block of lines, not a glyph |
| `CYCLE_ART` / `FAN_ART` | the two graphs that get walked: a dependency loop, and a call fan |
| `spinner(label, {frames, delayMs})` | animation + elapsed seconds on stderr; `.label()`, `.stop()`, no-op off-TTY |
| `withSpinner(label, fn)` | run `fn` under a spinner, stopped however it ends — how the CLI uses it |
| `treeLines(items)` | `├`/`└` connectors with continuation guides; a row's `lead` glyph is drawn into its branch |
| `edgeGlyph(kind, confidence)` | the arrow for a graph edge, dotted when inferred |

## Where it is used

- `sgx impact` renders callers as a depth tree whose branches carry the edge glyph:
  `├─▶ @jb7pz …` for a resolved call, `├⋯▶ … ~0.90` for an inferred one.
- `SGX_NO_SPINNER=1` turns the animation off without touching colour.

### The animation

The loading indicator is a graph, drawn over three lines, walked breadth-first from its root. The
frontier is hollow (`◉`), settled nodes are solid, unvisited edges are dotted — the same reading as
`sgx impact`. It is defined as a `GraphArt`: the shape it has fully traversed, plus one digit per
cell giving that cell's hop from the root.

```text
◉╌╌○╌╌○      ●━━◉╌╌○      ●━━●━━●      ●━━●╌╌○
┆     ┆  →   ┃     ┆  →   ┃     ┃  →   ┃     ┆   → …
○╌╌○╌╌○      ◉╌╌○╌╌○      ●━━●━━◉      ●╌╌○╌╌○
```

`CYCLE_ART` (above) is the default. `FAN_ART` — a root, a junction and two branches — runs for the
open-ended work: judging, syncing, big parses.

The block is redrawn in place (`\r`, cursor up, clear per row), the cursor is hidden while it runs,
and `stop()` winds the block back and clears it, so the command's own output starts on a clean line.
The label sits beside the middle row and is truncated to the terminal width — a wrapped line would
break the cursor arithmetic of the next redraw.

Every command that can make you wait now animates, via `withSpinner`:

| Command | Label | Animation |
| --- | --- | --- |
| the refresh every command runs first | `refreshing the graph` | cycle |
| `sgx index` | `indexing` | cycle |
| `sgx index --all` | `indexing N repositories` | fan |
| `sgx check` / `--all` | `checking the diff` / `checking every contract` | cycle |
| `sgx enrich` | `judging symbols` | fan |
| `sgx enrich --edges` | `judging edges` | fan |
| `sgx where` (routed) | `routing the question to concepts` | cycle |
| `sgx github` / `github sync` | `syncing GitHub` | cycle / fan |
| `sgx source add` / `sync` | `fetching <name>` / `syncing remote sources` | cycle / fan |
| `sgx improve` | `reading transcripts and telemetry` | cycle |
| `sgx parse` | `parsing N files` | cycle, fan over the pool threshold |
| `sgx repo scan` | `reading <repo>`, relabelled per repository | fan |
| `sgx watch` | `indexing before watching` | cycle |
| `sgx ui` | `starting the ui` | cycle |
