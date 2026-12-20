# Changelog

Each published version of the `sgx.sh` package. Changes to the `--json` output are listed under the
version that made them; see docs/json.md for what counts as breaking.

## Unreleased

- The project menu leaves out temp checkouts and linked worktrees. They stay in `projects.json`, so
  `?p=` still opens them, and the menu shows one while it is the current project or open in this
  server.

- The map labels its ends "Entry points" and "Foundations".

## 0.9.0

- One sgx daemon serves MCP and the web UI for every project on the machine. `sgx mcp` is now a
  relay to it (about 26 MB, no index, no model), so 20 open sessions no longer mean 20 indexes,
  watchers and model copies. The first relay to find no daemon starts it; `sgx serve`,
  `sgx serve status` and `sgx serve stop` manage it. `SGX_MCP_MODE=local` keeps the old
  in-process server.

- The daemon reloads itself when the installation changes: a successor binds the same port, the
  old daemon finishes its calls and exits. Nothing reconnects. A crashed daemon comes back on the
  next relay request or hook.

- `sgx ui` starts the daemon if needed and prints this project's address instead of running a
  server in the terminal. `bun run dev` follows the daemon's log.

- Claude Code can connect to the daemon directly over HTTP (`/mcp`, project in the `X-Sgx-Root`
  header). See "One server for every session" in the README.

- The project menu's path field suggests folders as you type and Tab completes them. "Choose a
  folder…" opens the system folder dialog (macOS, or Linux with zenity or kdialog).

- `--json`: `doctor` gains `daemon`.

## 0.8.0

- `/sgx` in Claude Code lists sgx's commands and says whether sgx is on in this checkout, and why.
  It runs the new `sgx status`. `sgx init --claude` writes it to `.claude/commands/sgx.md`, and
  `eject` removes it if sgx wrote it.

- `$sgx` in Codex does the same, as a skill in `.agents/skills/sgx` that runs only when asked for.
  `sgx init --codex` writes it; `eject` removes it.

- `sgx init --global [--codex]` wires sgx once for your user: hooks in `~/.claude/settings.json`,
  `/sgx` in `~/.claude/commands/`, the MCP server through `claude mcp add -s user`, and with
  `--codex` the MCP server and hooks in `~/.codex/config.toml` plus `$sgx` in `~/.agents/skills`.
  Hooks already in a Codex `hooks.json` aren't added again. `sgx eject --global` removes all of it.
  This replaces merging `sgx hooks` output by hand.

- `sgx enabled --prune` drops enabled-list entries whose directory is gone. `sgx doctor` reports
  whether `/sgx` and `$sgx` are installed.

- `bun run memory-ab` keeps its own sgx config, so eval checkouts no longer pile up in the
  machine's enabled list.

- `--json`: new `sgx status --json` (`root`, `on`, `why`, `tools`); each `doctor` host gains `command`.

## 0.7.0

- `sgx ui` prints its address and starts listening before the first index pass. It used to index
  the whole directory first and print nothing, so a large or non-git directory looked like a hang.
  The page waits for the pass to finish, and the terminal says so after a second.

- Edits cost less with the prompt pack. Quoted strings and file names the index doesn't have are
  left out of its search, a change request gets one body cut to the lines around its words, and a
  rename's list ends with a `perl -pi -e` command for the code files it lists. The pack's header no
  longer says to verify source, and the MCP instructions no longer say to brief files before editing:
  the edit hook already sends a file's notes. `explore` needs two words of a long query in a path
  before it seeds from that path. Measured in docs/v2/edit-cost.md.

- The prompt-context text in `--json` (`sgx context --json`) has the new header line, and a rename
  ends with the `perl` line.

## 0.6.0

- SGX checks npm or GitHub every 12 hours. Claude Code and Codex each receive reminders every
  12 hours while behind. Set `SGX_UPDATE_CHECK=0` or `SGX_OFFLINE=1` to turn them off.

- A fresh session no longer warns about older SGX connections in other Claude Code or Codex
  processes. The dashboard and `sgx doctor` still show all connections for the checkout.

## 0.5.0

- Managed MCP connections reload local updates and announce tool changes. The dashboard, session
  hook and `sgx doctor` warn about older connections and update failures.
- MCP and dashboard watchers refresh the index on startup and check for missed edits every five minutes.

## 0.4.0

- `sgx toggle` switches the current Git checkout on or off. Pass a path to switch another checkout.
  A project can opt out when a parent directory or the default enables it.

- `ask` and `find` share ranking with prompt context. Markdown passages, nearby lines and later
  session messages can answer a lookup. Document references keep their original paths.
- `doctor` checks agent setup. Enabled MCP hosts get nine tools by default, including `trace`.
- `explore` groups feature source, dependencies and tests. `read` returns exact files, symbols and
  ranges in batches. Both are available through MCP, the CLI and JSON.
- Hooks recommend these tools, flag repeated reads once and skip weak search matches.
- `learn` extracts local drafts and flags possible duplicates, conflicts and outdated anchors.
  `feedback` and `metrics` track file suggestions locally. Agents shows both reports.
- `across` searches explicit project scopes. `trace` and `impact` distinguish resolved and inferred links.
- JSON adds note file paths, optional matching excerpts and a separate group for possible top-level references.

## 0.3.0

- An index pass after a save no longer walks every ref. For each symbol name the change added,
  removed or renamed, the pass looked up the refs naming it with a query that read all of `refs`
  through `refs_from`, a table seek per row. Two route queries also scanned `refs` and `symbols`
  on every pass. On a monorepo's 3 GB index one save took minutes, and a seeded worktree's first
  pass ran for 16 hours. `find` waits behind that pass, so it hung too. The lookups now use
  `refs_member`, `refs_routes` and `symbols_routes`. On a synthetic index with 3 million refs, a
  pass that changed 2,189 names was still running after 15 minutes; it now takes 0.6 s.
- The first index pass after upgrading builds those indexes: 1 s at 3 million refs, 17 s at 30
  million. The prompt hook doesn't build them; it answers from the index as it is until `sgx mcp`,
  `sgx ui` or `sgx index` has.

- `sgx mcp` and `sgx ui` run index passes, and commit linking, on a worker thread with its own
  connection. Tool calls are answered from the last committed pass while one runs, instead of
  waiting for it: a `find` asked 300 ms into a 3.9 s pass answered after 4 ms instead of 3.6 s
  (docs/v2/responsive-find.md).
- A seeded worktree's MCP server answers at once instead of after its first pass, and each answer
  ends with a line saying the index is still a sibling's copy. A checkout with no index still waits.
- `find` keeps this checkout's vectors as int8 with one scale per row and patches them after each
  pass instead of rebuilding. At 1M rows: 0.23 s right after a pass instead of 3 s plus 0.85 s of
  coverage checks, and 0.98 GB of memory instead of 4.4 GB or more. Rankings against float32 on
  this repository: top 10 overlap 0.99, same first hit for 28 of 29 queries. Migration 22 adds
  `search_files.rev`.
- Restart `sgx mcp` and `sgx ui` processes started before the upgrade: in Claude Code, `/mcp`, pick
  sgx, reconnect. Until then they keep the old main-thread passes. When one writes to the index,
  MCP answers and the first prompt of each session say so, with those instructions.

## 0.2.0

- Embeddings move out of each checkout's index into `.git/sgx/vectors.db`, one store for the main
  checkout and every linked worktree, keyed by model and the hash of the text embedded. A new
  worktree embeds only what it changed: on a 9,876-file repository its first index took 2.3 s with
  nothing embedded, against 24 s and 89 s of CPU before, and its index is 44 MB instead of 105 MB.
  One process embeds at a time per repository. A vector no checkout used for 30 days is deleted.
  An existing index's vectors are moved into the store on the next refresh rather than made again;
  the pages they free stay in `graph.db` until `sqlite3 .git/sgx/graph.db VACUUM`
  (docs/v2/shared-vectors.md). Restart `sgx mcp` and `sgx ui` processes started before the
  upgrade: they still write vectors into `graph.db`.
- A checkout with no index starts from a copy of a sibling worktree's (or the main checkout's), made
  by `sgx mcp`, `sgx ui` and any command that refreshes the index. Its first pass parses only the
  files that differ: 0.7 s on the same repository, against 2.3 s from scratch. Its first full pass
  runs before the MCP server or UI answers from it, and writes no change-feed rows. Vectors an older
  sibling index still holds are copied into the store first. The hook in a checkout with no index
  reads an empty one in memory and starts `sgx index` in the background when a sibling can seed it;
  with no sibling it starts nothing.
- `sgx mcp` answers `initialize` before its first index pass, and tool calls wait for that pass. A
  fresh clone's MCP server answered in 65 ms instead of after its whole first index.
- `sgx enable [path]`, `sgx disable [path]` and `sgx enabled` keep a list in
  `~/.config/sgx/config.json` of the repositories `sgx hook` and `sgx mcp` run in. No list means
  every repository. Outside the list the hook prints nothing and creates no `.sgx/`, and `sgx mcp`
  serves no tools. `sgx init` adds its repository when a list exists (docs/v2/enabled-projects.md).
- The package ships the web UI prebuilt in `dist-web/`. React, Tailwind and `bun-plugin-tailwind`
  are dev dependencies, so installing `sgx.sh` no longer pulls in a second copy of Bun (the
  plugin's peer dependency).

## 0.1.0

First version on npm.

- `UserPromptSubmit` adds what the index has for the request (docs/v2/prompt-context.md): code the
  prompt names with its body and every use, code that matches with its body (or one line each when
  the match is weaker), the symbols of paths the prompt names, and matching commits for a question
  about who, when or which commit. At most 5,000 characters; nothing for a prompt with nothing to find
  (`continue`, `run the tests and commit`); a symbol shown once a session isn't shown again by this
  hook or the search hook. A file edited since the last index pass is re-indexed before its lines are
  quoted. A rename (`rename X to Y`) gets every line `git grep -w X` finds, code line by line and docs
  and data files as counts, and whether `Y` is already used. The hook loads the embedding model only
  when it is already on disk and the prompt passes the gate, and never downloads it.
  `SGX_PROMPT_CONTEXT=0` or `"promptContext": false` turns it off. `sgx context "<prompt>"` prints
  the same, with a new `--json` shape in docs/json.md.
- Search indexes functions longer than 28 lines also as 20-line windows of their body, folded into the
  function when ranked, and `find --json` hits gain `key` and, for a window match, `focus`. A query
  is also searched in the words code uses for what it describes (`cap`: `max`, `limit`; `two
  days`: `86_400_000`), and the embedding list leaves out Markdown and config. Every file's search
  rows are rebuilt once after upgrading.
- The index moves from `.sgx/graph.db` to the git directory, `.git/sgx/graph.db` (a linked
  worktree's own git directory; `.sgx/` outside git), and an existing one is moved on the next run.
  Agents renaming with `grep -rl name . | xargs sed -i` listed the database, which holds every symbol
  name, and sed failed on it; they already leave `.git` out. Notes and caches stay in `.sgx/`. An
  `sgx mcp` or `sgx ui` started by an earlier version answers "disk I/O error" after the move;
  restart it (`/mcp` in Claude Code reconnects the server).
- Under Bun, a process that loaded onnxruntime-node now exits through libc `_exit` after flushing
  its output: Bun panicked in the addon's destructors at exit once, after `sgx index` had finished.
- `scripts/context-eval.ts` checks whether the prompt's context carries each answer, over the
  benchmark prompts, a set written after the ranking was frozen (`--set fresh`) and prompts with
  nothing to find. `--suite concept` gains two Vite tasks (`vite-env`, `vite-hmr`), and Codex runs
  with its curated plugins turned off.
- `sgx find "<question or name>"` and the MCP tool `find`: the top five symbols with `path:line`,
  signature, doc comment, the body lines where the words are, callers count, notes and the values of
  constants the excerpt uses. Ranking puts an exact name first, then merges keyword search (FTS5 over
  split names, docs and body lines) with a local embedding model by reciprocal rank fusion. New
  `--json` shape in docs/json.md.
- `sgx index` builds the search index and the embeddings and afterwards updates only changed files
  and symbols. The model (`Snowflake/snowflake-arctic-embed-xs`, 23 MB) is downloaded once at a pinned
  revision into `~/.cache/sgx/models`. `onnxruntime-node` and `@huggingface/tokenizers` are optional
  dependencies; without them, in the compiled binary, or with `SGX_VECTORS=0`, search uses keywords
  only. `sgx index --json` gains `vectors` (null when off).
- `PreToolUse` on `Grep`, and on `Bash` running `rg`, `grep` or `git grep`, adds sgx's top three
  matches for the pattern when it reads as two or more words: once per set of words, at most four
  searches a session, keywords only. Nothing for a pattern that names a symbol the index has, or a
  grep reading a pipe. The matcher gains `Grep`; run `init` again to widen it.
- `sgx mcp` offers Claude Code `find` and `review`, plus `ask` and `note` once the repository keeps
  notes; Codex the same without `find`; other hosts, which have no sgx hooks, all six.
  `"mcpTools"` in `sgx.json` or `SGX_MCP_TOOLS` lists them instead. Every tool is always-loaded with a one-line description, and the instructions are one
  sentence that no longer asks for `review` before finishing (agents called it after every edit). In Claude Code this removes the
  `ToolSearch` turn before the first sgx call and about 600 tokens a turn of deferred-tool overhead.
- `--suite concept` in `scripts/memory-ab.ts`: five tasks whose prompt describes behaviour in words
  the code doesn't use, one on Vite at a pinned commit. Codex `turns` now counts model steps (tool
  calls plus the final message) instead of final messages. `--work` sets where the copies go.
  `scripts/find-eval.ts` scores `find`'s ranking on a set of questions with known answers.
- `scripts/memory-ab.ts` runs Codex as well as Claude Code (`--agents claude,codex`). Codex runs with
  its own `CODEX_HOME` so the user's plugins and hooks stay out, and each sgx-arm row records whether a
  hook or an sgx tool actually reached the agent. The `claudemd` arm is now `notesfile`. Results from
  2026-12-05 are in docs/v2/agents.md.
- `--suite daily` runs four everyday tasks on this repository at a pinned commit with every note
  removed (callers, a commit lookup, a planted bug, a rename), to see what sgx does when no note
  applies.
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
