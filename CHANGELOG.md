# Changelog

Each published version of the `sgx.sh` package. Changes to the `--json` output are listed under the
version that made them; see docs/json.md for what counts as breaking.

## Unreleased

- The project name in `sgx ui`'s top bar is a menu: the repositories sgx has opened on this machine,
  and a field to open another by path. One server holds several projects, picked by `?p=<id>`.
  `sgx ui` and `sgx init` record the repository in `~/.config/sgx/projects.json`
  (`SGX_CONFIG_DIR` overrides). `GET`/`POST /api/projects` list and add. See
  docs/v2/project-switcher.md.
- `sgx ui` is rebuilt as four sections: Explore (the project, an area, a file's source with its notes,
  callers and links to definitions), Memory, Agents and Review, with a palette on `⌘K`. See
  docs/v2/ui.md.
- Memory opens on a review queue: questions, stale notes and proposed notes, decided from the
  keyboard (`J` `K` `A` `X` `E`), with the next one opening after each decision. All notes is grouped
  by area and shows what is written down about each area, and which areas have nothing.
- Asking has its own page, `#/ask?q=`, with the answer by source beside the text an agent gets for
  the same question. The palette and the project page both open it.
- The project page says what is written down, how many notes reached how many agent sessions in the
  last two days, and which busy areas have no note. The map shows the notes in each area.
- The look follows Vercel's dashboard and is denser: Geist and Geist Mono (bundled, no network),
  black and white greys, one 44 px top bar with underlined tabs and a three-way theme switch, smaller
  type and padding. A note's kind is a pill, and a note is drawn on an amber surface wherever it
  appears. The note reader puts what agents get beside the note on wide screens.
- Routes of the UIs before this one (`#/atlas`, `#/graph`, `#/notes`, `#/session`) no longer redirect.
- The session-start brief counts the notes an agent can be shown; it used to count retired notes too.
- A shell command that names a repository file (`cat`, `sed -n`, `rg pattern file`) brings that file's
  notes, as a `Read` does. The `PreToolUse` matcher gains `Bash`; `init` widens the matcher an earlier
  version wrote. Claude Code's Code Mode reports a REPL `$` command as `Bash` and a `file()` read as
  `Read`, so both reach the hook. See docs/v2/shell-reads-and-rust-methods.md.
- Rust method calls resolve through typed receivers: parameters (`lake: &mut Lake`), `let` with a type,
  `Type::f(..)`, `Type { .. }` and `Arc::new(..)`, behind `?`, `.await` or `.unwrap()`. A member is
  found in any file of the type's crate, since `impl` blocks are split across files. Workspace crates
  resolve by name (`use dux_lake::Lake`), and `pub use` is followed as a re-export; it used to be
  recorded with `pub use` in its source and resolved nowhere.
- Rust receiver chains are typed step by step: struct fields (`self.0.data.lake`), locks
  (`lake.lock().map_err(..)?`), `Result`/`Option` unwrapping and repo methods' return types. A
  chain through an outside type (`reqwest::Client`) links nothing. Full module paths
  (`crate::results::save()`) resolve at 1.0. On dux, 0.9 Rust call edges went from 5,433 to 13,046
  with none lost; `Lake.publish` now shows its caller in `dux-compute/src/io.rs`. Existing indexes
  reparse once (extractor version 3). A change to a Rust struct body or signature re-resolves every
  chain receiver, so an edge moves when a field type changes in another file.
- Indexing no longer hangs when parse workers crash. A worker that died before taking a batch (its
  module failed to load) stayed on the idle list and was handed batches that never came back, and the
  queue was parsed inline only when a single worker had been running. Now dead workers leave the pool
  and the queue is parsed inline once none are left.
- `scripts/sgx` runs `bun install` when the checkout has no `node_modules`. Without it the main
  thread resolved packages through Bun's auto-install and every parse worker failed to load.
- The UI server adds `/api/tree`, `/api/source`, `/api/wiring` and `/api/tool`; `/api/area`,
  `/api/session` and `/api/note` carry more fields, and `/api/overview` has `memory`. No `--json`
  output changed.

## 0.1.0

First version on npm.

- Commands: `init`, `eject`, `ui`, `ask`, `brief`, `symbols`, `graph`, `areas`, `gaps`, `note`,
  `notes`, `accept`, `retire`, `answer`, `distill`, `reanchor`, `sessions`, `review`, `handoff`,
  `digest`, `relay`, `github sync`, `index`, `import-v1`, `mcp`, `hook`.
- Every command takes `--json`, `handoff` included. The output of each is in docs/json.md.
- Test commands in a session carry `passed`, `failed` and `total` when the runner printed a summary;
  a run of zero tests is not a pass.
- Commands started at the same time in one checkout wait for one index refresh instead of failing.
- `symbols`, `brief`, `graph` and the MCP `brief` tool refuse paths outside the repository.
- `brief` on paths that aren't indexed returns empty briefs in the paths shape.
- `digest` counts a commit once per area.
- `init` from an installed package writes `sgx` or `bunx sgx.sh` into hooks and MCP entries.
- `sgx ui` is styled when run from any directory.
- `init --codex` wires `UserPromptSubmit` too, and adds it to a config wired before.
- `init --opencode` on opencode 2 writes a plugin for its `{ id, setup }` API that appends a file's
  notes to read, edit, write and patch results.
- `review` analyses up to 1000 changed symbols instead of 60.
