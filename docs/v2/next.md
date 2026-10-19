# Round three: fourteen improvements

What this round adds to the v2 slice, and how. Each one ships with a test or a browser check.

| Change | Why | How |
|---|---|---|
| `sgx v2 eject` | wiring must come back out cleanly | remove only entries that run `v2 hook` or `v2 mcp`, the `sgx-v2` MCP entries, the marked `AGENTS.md` block and the marked plugin |
| v2 wired into this repository | dogfood it; the stop hook was right that nothing used it | `sgx v2 init --claude` here, then a real headless Claude Code session to confirm a note arrives |
| Import from v1 | v1 users have notes in `graph.db` and decisions in the map | `sgx v2 import-v1`: v1 `notes` rows become gotchas anchored by handle, map `decision`/`risk` nodes become decisions/gotchas with their anchors |
| Re-anchor moved symbols | a rename or move orphans a note today | `sgx v2 reanchor`: an anchor whose symbol is gone but whose body hash now lives under another path or name is rewritten to it; ambiguous matches are reported, not guessed |
| Edit a note on the Notes screen | accept/reject alone forces editing the file by hand | title, kind, body and anchors editable; saving re-pins the anchors |
| Supersede | decisions change; the old one should stay readable | "Replace with a new note" writes the new note with `supersedes:` and retires the old |
| Commits since a note | "still holds" needs evidence | the note view lists commits that touched its anchored files after it was written |
| Answer questions from Now | a question shouldn't need three clicks | inline Decide box on question items in "Needs you" |
| Knowledge gaps | where notes are missing is where they matter | areas with the most commits and agent sessions and no notes; `sgx v2 gaps`, and a list on Now |
| Sessions screen | Now shows eight; history is longer | every session with filters: agent, working or ended, edited code, untested, area |
| Handoff | moving work between agents loses context | `sgx v2 handoff <session>`: intent, what changed, checks, notes, open questions, as Markdown another agent can start from; a copy button on the Session screen |
| Digest | teams want "what happened this week" | `sgx v2 digest --days 7`: sessions, commits, notes added and accepted, decisions, stale notes, busiest areas |
| Ask, explained | lexical hits aren't an answer | `sgx v2 ask --explain` and an Explain button: a model writes a short answer from the retrieved notes, code lines and commits, citing each |
| Graph as Mermaid | the graph should travel into docs and PRs | `sgx v2 graph <node> --mermaid` and "Copy as Mermaid" on the Graph screen |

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
