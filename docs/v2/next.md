# Round three: fourteen improvements

What this round adds to the v2 slice, and how. Each one ships with a test or a browser check.

| Change | Why | How |
|---|---|---|
| `sgx eject` | wiring must come back out cleanly | remove only entries that run `v2 hook` or `v2 mcp`, the `sgx-v2` MCP entries, the marked `AGENTS.md` block and the marked plugin |
| v2 wired into this repository | dogfood it; the stop hook was right that nothing used it | `sgx init --claude` here, then a real headless Claude Code session to confirm a note arrives |
| Import from v1 | v1 users have notes in `graph.db` and decisions in the map | `sgx import-v1`: v1 `notes` rows become gotchas anchored by handle, map `decision`/`risk` nodes become decisions/gotchas with their anchors |
| Re-anchor moved symbols | a rename or move orphans a note today | `sgx reanchor`: an anchor whose symbol is gone but whose body hash now lives under another path or name is rewritten to it; ambiguous matches are reported, not guessed |
| Edit a note on the Notes screen | accept/reject alone forces editing the file by hand | title, kind, body and anchors editable; saving re-pins the anchors |
| Supersede | decisions change; the old one should stay readable | "Replace with a new note" writes the new note with `supersedes:` and retires the old |
| Commits since a note | "still holds" needs evidence | the note view lists commits that touched its anchored files after it was written |
| Answer questions from Now | a question shouldn't need three clicks | inline Decide box on question items in "Needs you" |
| Knowledge gaps | where notes are missing is where they matter | areas with the most commits and agent sessions and no notes; `sgx gaps`, and a list on Now |
| Sessions screen | Now shows eight; history is longer | every session with filters: agent, working or ended, edited code, untested, area |
| Handoff | moving work between agents loses context | `sgx handoff <session>`: intent, what changed, checks, notes, open questions, as Markdown another agent can start from; a copy button on the Session screen |
| Digest | teams want "what happened this week" | `sgx digest --days 7`: sessions, commits, notes added and accepted, decisions, stale notes, busiest areas |
| Ask, explained | lexical hits aren't an answer | `sgx ask --explain` and an Explain button: a model writes a short answer from the retrieved notes, code lines and commits, citing each |
| Graph as Mermaid | the graph should travel into docs and PRs | `sgx graph <node> --mermaid` and "Copy as Mermaid" on the Graph screen |

## Where each one ended up

All fourteen are built. `bun test src/v2` has a test for each command-line and storage piece (31 in
all); the screens were checked in Chrome against this repository.

- Eject: round trip test (init then eject leaves the files as they were).
- Wiring here: `.claude/settings.json` and `.mcp.json`; a headless Claude Code session got the
  verify-edit gotcha from the hook.
- Import from v1: tested on the fixture. This repository has nothing to import (topics only, no v1
  notes).
- Re-anchor: a function moved to a new file follows by body hash; a second run moves nothing.
- Edit, Replace, commits since: checked in the browser on a throwaway note, then deleted. The edited
  file had the new title and a re-pinned anchor; the replacement had `supersedes:` and the old note
  `status: retired` with a "Replaced by" link.
- Decide on Now: the box appears under the open question.
- Gaps: `scripts`, `src/mcp`, `src/watch`, `src/db`, `src/context`, `src/render` here.
- Sessions screen: 80 sessions; "No passing test after edits" leaves 6.
- Handoff: checking it on the Codex session found three bugs, now fixed: repeated prompts, a
  `cat …-typecheck.log` counted as a type-check, and docs-only edits flagged as untested.
- Digest: the CLI and "This week" on Now.
- Explain: 4 seconds through `claude -p`; only cited sources are listed.
- Mermaid: the CLI and "Copy as Mermaid".

## Round four: what checking it turned up

Each of these was found by running sgx on this repository, then fixed with a test.

- The watcher never re-mined git, so a commit made while the UI ran never reached the graph or the
  digest. It now reads HEAD every 2 seconds (two file reads) and runs a full pass when it moves.
- One-off commands (`ask`, `brief`, `review`) indexed only an empty index, so they answered from
  stale code. They refresh first, and carry on from the last index when the UI's watcher holds the
  lock (`SQLITE_BUSY`) instead of crashing.
- A test command after a heredoc wasn't seen (only the first line was classified), and a run piped
  into `grep` counted as passed whenever grep matched. Commands keep every line outside heredoc
  bodies; a test's outcome comes from its own summary. This session went from 20 recorded test runs
  to 57, 16 of them failures.
- `note --dry-run` wrote a note: every command accepted every flag. Each command now lists the flags
  it reads and refuses others before writing anything.
- An unknown command indexed the repository before failing; it now fails at once with the nearest
  name.
- A symbol with no commits of its own showed its file's commits as "Commits that changed it"; the
  group now says "its file".
- Small output fixes: "1 files", "1 test file that reach", whole minified lines in `ask`, retired
  notes counted as added this week, and the Sessions screen telling you to change filters when there
  were no sessions at all.
- The relay shows on Now as "Teammates' agents", under Needs you.
- `sgx hook` ignores whatever follows it, so a repository still wired by v1 (`sgx hook
  session-start --transparent`) gets v2's hook instead of a failed one.
- A Codex sub-agent's rollout replays its parent's `session_meta`, so it took the parent's id and
  the UI listed one session twice. The first `session_meta` in a file now names the session.
- `scripts/sgx` found the checkout from its own directory, so linked into `~/.local/bin` it ran
  `~/.local/src/cli.ts`. It follows symlinks first.
- The indexer still re-applied stored semantic edge verdicts and skipped mirrored sources, the only
  reason `src/semantic` and `src/sources` were kept. Both calls and both areas are gone.
- A top-level area like `src` can't take a concept note by directory without the note covering
  every file under it, so the atlas also takes a concept note anchored to one of the area's files.
  Concept notes now describe `src`, `src/flavors`, `src/analysis`, `src/db`, `src/git` and
  `src/watch`, whose header comments described v1.

### The atlas and file graph, read blind

A fresh agent shown only screenshots, with no other context, answered comprehension questions and
rated each picture. The atlas went from 2 of 5 to 3 of 5 to the version below; the file graph from
4 to 4.

- The atlas draws, at rest, only the arrows no longer chain implies (a transitive reduction over
  strongly connected components, so a cycle keeps its edges and an edge into it isn't lost), and
  ranks areas by those same arrows. Every import of a box is still one hover away, numbered.
- Columns are cut between dependency levels where the fewest arrows would land inside a column, then
  where columns stay even; inside a column, earlier levels sit higher, so an import there points
  down. Boxes are narrower so four columns fit at a readable size.
- Arrow ends are spread down a box's side, so arrows into `src/db` don't share one arrowhead.
- Imports made by test files aren't architecture and aren't drawn; `src/v2` no longer imports
  `src/root.ts`, which made `src` and `src/v2` import each other.
- The file graph draws one line per group; links between neighbours show on hover. Capped groups
  have "show all".
- At rest only forward arrows are drawn (into a column further right, or to the box right below); a
  box whose imports aren't all drawn says how many more show on hover. The canvas labels its two
  ends ("Uses the rest", "The rest is built on these"). A column keeps the order that crosses fewest
  lines, with an importer moved above what it imports when the two share a column. A box with no
  forward arrow still shows its heaviest import, so nothing that imports reads as isolated.
- Five blind rounds in all. The last two used two testers each: both rated the atlas 3 of 5 and
  answered every comprehension question correctly (foundation, entry points, a full chain from `src`
  to `src/db`, what `src/index` imports directly). What still costs them is crossings between the
  middle columns, and that the direction is learned from the caption or the end labels.

## v1 removed

This tree has no v1: `sgx <command>` runs `src/v2/cli.ts`. [cut.md](cut.md) says what stayed and
what went.
