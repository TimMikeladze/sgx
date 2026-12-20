# sgx v2: project memory for people and agents

sgx v2 keeps what a team learns about its code, records what each agent did, and hands both back at
the moment they matter: when an agent opens a file a decision governs, and when a person reviews the
change. The code graph stays as the engine underneath. It anchors knowledge to symbols and computes
blast radius; it stops being the thing agents are asked to query instead of `grep`.

The reasons are in [analysis.md](analysis.md). In short: agents don't use sgx's retrieval tools,
benchmarks show they don't need them for tasks they can already do, and the knowledge features that
would help them have no data and no way to be shared.

No compatibility with v1 commands, tools, tables or routes. A one-time importer brings over notes and
map decisions if they exist.

## The loop

```
          ┌───────────── brief ─────────────┐
          │  session start, prompt, opening │
          │  a file: notes anchored there,  │
          │  other agents' work in flight   │
          ▼                                 │
   agent works ──── trail ────► session record
          │   prompts, edits, commands,     │
          │   tests and their exit codes    │
          ▼                                 │
       review ◄─────────────────────────────┘
   person reads the change: areas, callers,
   tests run or missing, notes it touches,
   notes it proposes; accepts or rejects
          │
          └──► accepted notes feed the next brief
```

The loop only pays off if writing a note is one command and reading one costs nothing until it
applies.

## Nouns

Four, and nothing else in the interface.

| Noun | What it is | Lives in | Shared |
|---|---|---|---|
| Note | A decision, rule, gotcha, concept or open question, anchored to code | `.sgx/notes/*.md` | yes, through git |
| Session | One agent run: intent, edits, commands, checks, outcome | `.sgx/local.db`, built from hooks and transcripts | no |
| Change | A diff (working tree, branch against its base, or a PR) and its review | computed | the PR body |
| Area | A part of the project with a purpose, owners, notes and activity | computed from directories and concept notes | yes, through its concept note |

The code index (files, symbols, edges, history) is derived and can be deleted at any time.

## Notes

One Markdown file per note under `.sgx/notes/`, committed with the code.

```markdown
---
kind: rule
title: Lookup refuses to render from a snapshot that changed
status: proposed
anchors:
  - src/lookup/materialize.ts#lookupMaterialize@3owbru0p
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

A candidate carries the root, generation, epoch and sgx version it was built from; `lookupMaterialize` answers `stale / snapshot-changed` when any differs. Don't relax this to a warning: the offsets it renders from would point into a different file.
```

That is `.sgx/notes/lookup-refuses-to-render-from-a-snapshot-that-changed.md` in this repository,
written by `sgx v2 note rule "…" --on src/lookup/materialize.ts#lookupMaterialize --body "…"`.

| Field | Values |
|---|---|
| `kind` | `decision` (context, options, choice, consequences), `rule` (must stay true), `gotcha` (surprising behavior, a past failure), `concept` (what an area or idea means), `question` (needs a person) |
| `status` | `proposed` (default for anything an agent writes), `accepted`, `retired` |
| `anchors` | `path#qualname@bodyhash` for a symbol, `path` for a file or directory. sgx fills the hash when it writes the note |
| `by` | agent and session, or a person's git name |
| `supersedes` | the slug of the note this replaces |

Freshness is computed, never stored: `current` when every symbol anchor's body hash still matches,
`changed` when one differs, `missing` when the symbol is gone. A changed anchor means "check this is
still true", not "this is false". Accepting or editing a note re-pins its hashes.

The file name is a slug of the title. One file per note keeps merge conflicts rare and makes the PR
diff readable: knowledge changes show up beside the code they describe, reviewed by the same people.
`CODEOWNERS` can require a reviewer on `.sgx/notes/`. An accepted note is one with `status: accepted`
on the default branch; proposals made on a branch travel with it.

Existing Markdown with `covers:` front matter is read as a `concept` note anchored to what it covers.
Teams that already write design docs get them in briefs without moving anything.

A question is a decision without a choice. An agent that hits a fork it shouldn't decide writes
`sgx note question "Retry a request after a disconnect?"` and carries on or stops. The person answers
in the UI, which turns it into an accepted decision, and the next agent that touches that code gets
the answer in its brief.

## Sessions

A session is built from what the agent host already records, so it needs no agent cooperation:

| Field | From |
|---|---|
| agent, session id, branch, worktree | hook input or transcript header |
| intent | first real prompt, harness wrappers stripped |
| edits | `Edit`, `Write`, `apply_patch` paths, mapped to symbols through the index |
| reads | file paths read, counted, not listed by default |
| commands | shell commands; test runners recognized with their exit codes |
| outcome | the agent's last message (`last_assistant_message` on `Stop`) |
| notes | notes written during the session |
| state | `working` when an event arrived in the last 5 minutes, otherwise `ended` |

Transcripts from Claude Code (`~/.claude/projects/<slug>/*.jsonl`) and Codex (`~/.codex/sessions`)
backfill history for sessions that ran without hooks.

`sgx distill <session>` (or "Draft notes from this session" on the Session screen) turns a finished
session into at most three proposed notes. A model reads the session's prompts, the files it edited,
the commands that failed before they passed, its last message, and the titles of the notes that
already exist; sgx keeps only notes with a known kind and anchors among the files and symbols the
session touched, and writes them as `proposed` with the model named in `by`. It is a model call, so it
runs when a person asks for it. Sessions stay on the machine. Nothing in a
transcript becomes shared knowledge unless someone writes or accepts a note.

## Changes and review

`sgx review` compares the working tree against a base: the merge-base with the default branch on a
feature branch, `HEAD` otherwise. The packet answers "is this safe and does it match what we know":

- Areas touched, with the changed symbols in each (added, modified, removed).
- Blast radius per symbol: callers outside the change and the files they live in.
- Checks: test files that reach the change, and whether a session ran them after the last edit, with
  the exit code. Three states, never collapsed: `passed`, `failed`, `not run`. A change no test reaches
  says so.
- Notes that govern the changed code. A rule whose anchor body changed is listed first: someone has to
  confirm it still holds.
- Notes added or edited in the diff, to accept or reject.
- Sessions that edited these files, with their intent and outcome.

`sgx review --pr` prints the same packet as Markdown for a PR description, so the reviewer on GitHub
sees the agent's intent, the checks and the knowledge changes without opening sgx. `sgx review --save
--verdict approved|changes|comment` (or Save review on the screen) writes the packet with the verdict
to `.sgx/reviews/`, committed with the change; the graph shows it on every file it covered.

## Asking

`sgx ask` answers "how does X work" and "where is X" for people and agents. It looks in this order
and labels where each part of the answer came from:

- Notes: a concept note whose title or body matches, then decisions, rules and gotchas.
- Areas: an area whose name or purpose matches, with its entry points.
- Code: symbols by name and full text, and lines where two or more of the question's words meet.
- History: commits, saved reviews and pull requests whose text matches; first for why, when and who.
- Sessions: past sessions whose intent matches, with what they changed.

```sh
sgx ask "how does a note reach an agent"
sgx ask "why is knowledge stored in git"
```

With no notes, the answer is the matching area, its purpose from the header
comments, and the symbols; a person or agent who then explains it well can save that as a concept
note, and the next `ask` starts from it.

## The knowledge graph

Everything above is one graph: areas, files and symbols; notes, documents and concepts; commits,
people (agents included, from `Co-Authored-By` trailers), pull requests and their reviews, saved
reviews; and agent sessions. Edges have a relation and a label, and inferred ones say so. Nothing is
stored for it. [graph.md](graph.md) has the node and edge types, the query, and the screen.

## Areas

An area is a directory that holds code, chosen the way a person would draw the project on a
whiteboard: `src/index`, `src/ui`, `mod`. Each area shows:

- Purpose: the area's `concept` note if there is one; otherwise the header comment (or main export's
  doc) of the area's entry file, such as `index.ts`, `app.ts` or a file named after the directory;
  otherwise "no description yet" with a button to write the concept note. The most imported file's
  comment describes that file, not the area, so it only appears in the tour.
- Rules, decisions and gotchas anchored inside it.
- Owners from git, by recent commit share.
- Activity: commits in the last 90 days and sessions in the last 14.
- Entry points: the most called exported symbols.

A model can draft a missing concept note as a `proposed` note with its model named in `by`. That is
optional and never required to make the page useful.

## Agent contract

The benchmark evidence sets the rules:

- Add nothing to a turn unless there is something the agent cannot get from the prompt or the code.
  With no notes, a session pays for the tool guidance at start and the prompt pack
  ([prompt-context.md](prompt-context.md)), which is empty for a request with nothing to find.
- Never deny, rewrite or delay a tool call.
- Name shell commands, not MCP schemas. Agents call `sgx note` from Bash like any other command; there
  is no schema in every turn.
- Show each note at most once per session.

### Hooks

| Event | What sgx does | Output to the model |
|---|---|---|
| `SessionStart` | records the session; runs `sgx learn`; builds a brief | which sgx commands to reach for (one sentence per offered MCP tool, about 120 tok), a one-line `sgx note` hint (in every enabled repo, notes or not, so the first note gets written without a per-repo `AGENTS.md` line), then only non-empty parts: other agents working in this repo and what they are touching, questions answered since the last session, new local drafts |
| `UserPromptSubmit` | matches the prompt against note titles and bodies and past session intents, then looks the request up in the index (docs/v2/prompt-context.md) | up to two notes, "a codex session on 10-18 worked on this; it wrote docs/redesign/" when an earlier session had nearly the same intent, and the code the request names or matches with bodies and uses, under 5,000 characters |
| `PreToolUse` on `Read`, `Edit`, `Write`, `MultiEdit`, and `Bash` commands that name a repository file | finds notes anchored to that file or its symbols | up to three notes not yet shown this session, accepted first; a changed anchor says "may be out of date" |

`sgx init` wires only these three. Edits, commands, test exit codes and the outcome come from the
transcripts Claude Code and Codex already write, read when `sgx sessions`, `sgx learn` or the UI asks,
so there is no `PostToolUse` or `Stop` hook. A `Stop` hook that blocks once per session to ask for a
note (`handoff: "ask"` in earlier drafts of this doc) was never built: it costs a turn per session and
the memory benchmark hasn't shown it pays. `SessionStart` runs `sgx learn` instead, which keeps local
drafts from finished sessions for a person to promote or dismiss.

Hooks are short CLI calls. When `sgx ui` is running, Claude Code can use `http` hooks that POST to it
instead and skip the process start.

Codex gets the same through its `SessionStart` and tool hooks, once the project is trusted. opencode
1 gets them through a plugin that appends notes to read and edit results; opencode 2 calls only a
plugin's `setup`, so it gets the MCP tools and an `AGENTS.md` instruction. Hosts with no hooks get the
CLI and an `AGENTS.md` line.

### Commands an agent uses

```sh
sgx brief src/lookup/materialize.ts     # notes, owners, callers, tests for these paths
sgx brief "add retry to request delivery"  # the same, for a task described in words
sgx ask "how does the indexer detect a moved symbol"
sgx graph src/index/indexer.ts#indexRepo   # callers, tests, commits, people, notes, sessions
sgx note gotcha "Bun HMR is blank under router-core 1.171" --on src/ui/server.ts
sgx note question "Retry a request after a disconnect?" --on src/map/agent.ts#AgentStore.claim
sgx review                              # the packet for the current change
sgx handoff <session>                   # a session as Markdown the next agent starts from
```

Enabled hosts get the same nine MCP tools by default. Start with `explore` for a feature and
`read` for exact source. Use `find`, `ask`, `graph`, `brief`, `trace`, `review` and `note` for focused
tasks. `SGX_MCP_TOOLS` takes precedence over `mcpTools` in `sgx.json`. See [reading](reading.md).

`sgx init --claude --codex` merges the hooks into `.claude/settings.json` and `.codex/config.toml` and
the MCP server into `.mcp.json` and `[mcp_servers]`, adding only what is missing. `sgx eject` takes
out exactly those entries and nothing else.

## People

On the earlier redesign attempt the user called a stripped-down dashboard a regression from the v1
UI, said the canvas graphs looked good but didn't mean anything, and picked two things to understand
first: what the project does and how it works, and what agents are doing and what needs attention.
So the first screen shows both, the graph carries meaning in every box and arrow, and nothing on the
first screen is an index metric.

The first UI built from this was six screens (Now, Atlas, Graph, Sessions, Review, Notes) and an Ask
palette. It had no way to read code and showed nothing of what agents receive, so it was rebuilt
around one explorer. That one read as a code browser with the notes beside it, so Memory became a
review queue and a library, asking got its own page, and the project page states where the memory
stands. [ui.md](ui.md) describes the UI as it is.

Index statistics and sgx's own usage telemetry move to a diagnostics page for whoever maintains sgx.

## Collaboration

Git is the collaboration layer. Notes are files, so sharing is a push, review is a PR, history is
`git log`, ownership is `CODEOWNERS`, and permissions are the repository's. This drops the shared
service, membership model and role system the earlier proposal in `docs/redesign/` needed, and works
for a team on day one.

What git does not give is the live view: what teammates' agents are doing right now. That comes later
as an optional relay. Each machine posts session summaries (agent, branch, areas, intent, no code) to
a shared endpoint, and Now shows them beside local sessions, with a warning when two sessions edit the
same symbols. It is the only part of v2 that needs a server.

## Decisions

A decision note holds context, options, the choice and its consequences, the same fields as an ADR.
Decisions reach the people and agents who need them three ways: an agent touching governed code gets
it in its brief; a reviewer sees it in the packet when the change touches its anchors; an area page
lists it. A decision whose anchors changed shows up in "needs you" so someone confirms or supersedes
it. Superseding keeps the old note with `status: retired` and a link to the new one.

## Storage

| Path | Contents | Committed |
|---|---|---|
| `.sgx/notes/*.md` | notes | yes |
| `sgx.json` | config | yes |
| `.sgx/index.db` | files, symbols, edges, refs, git history; rebuildable | no |
| `.sgx/local.db` | sessions, events, which notes each session was shown | no |

Nothing durable lives in a rebuildable database. `.sgx/.gitignore` ignores everything except `notes/`.

## What happens to v1

| v1 | v2 |
|---|---|
| parse, index, resolve, impact, check, git mining | kept as the engine; indexing made pure, git mining a separate pass |
| `notes` table, map nodes, ADR writer, documents layer | one note file format |
| mind map tree and its 24 subcommands | areas and notes; the map view goes |
| map tasks, done-gate, frozen and ask-first topics | tasks belong to the agent or the tracker; a `rule` note covers "ask first" |
| agent store, agent feed, mod live feed | sessions from hooks and transcripts |
| recall | session search; transcripts stay local evidence |
| guard, shims, transparent mode, auto mode, trace | removed |
| 21 MCP tools | 5 |
| 41 CLI commands | `init`, `eject`, `brief`, `ask`, `graph`, `note`, `review`, `sessions`, `handoff`, `digest`, `gaps`, `areas`, `ui`, plus `index`, `hook`, `reanchor` and `import-v1` for plumbing |
| `git log`, `git show`, `github pr`, `recall` commits | the graph's commit, person, pull request and review nodes |
| 15 UI routes | Now, Project, Review, diagnostics |
| `find`, `search`, `where` | folded into `ask`; concept judgments stay as an optional accelerator |
| narrator | drafts missing concept notes as proposals |
| GitHub sync | PR packets and linking PRs to sessions |
| workspaces and cross-repo links | kept; one `sgx repos` command |
| usage and improve | diagnostics |
| `verify-edit` | folded into review with three-state checks |

## Build order

Each step ships on its own and is measured before the next.

1. Notes, freshness, the `PreToolUse` and `UserPromptSubmit` briefs, `sgx note` and `sgx brief`. Useful
   with no UI.
2. Sessions from hooks and transcripts, `sgx review`, `sgx review --pr`, and the Now and Review screens.
3. Areas and the Project screen. Remove v1 commands, tools, tables and routes.
4. Codex and opencode parity, cross-repo review, the optional relay.

## How we'll know

The first run of the memory benchmark is in [agents.md](agents.md): on two tasks where the answer is
in a note, plain Claude Code passed 0 of 12 and v2 passed 12 of 12 at the same turns and cost; pasting
the notes into CLAUDE.md also passed, at about 1.9× the cost per run.

The existing A/B harness, with one new suite. Memory tasks are tasks where the right answer depends on
something written down, not in the code: a gotcha that breaks the obvious fix, a decision that rules
out the obvious design, a rule a refactor must keep. Seed the notes, run plain against sgx at n≥3, and
judge with the checklist. sgx must win on score without losing on turns; the cost of the injected
notes is part of the comparison.

Beyond that:

- Per-session tokens added by hooks: median 0 in a repository with no notes, p90 under 600 with notes.
- Notes written per week by agents and by people, and the share accepted.
- Questions answered, and how long they waited.
- Review: time for a person to say what a change did and what is unverified, with and without the
  packet.

## The slice built with this design

`src/v2/` is a working slice of steps 1 to 3 running on this repository's real index, git history and
agent transcripts. [README.md](README.md) says how to run it and what it does not do yet.
