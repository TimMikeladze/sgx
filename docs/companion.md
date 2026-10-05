# Companion: the live map, merged into sgx

Status: built (2026-10-05) on branch `companion` — see §17 for where the build departs from this plan
Source project: `mind-map-mod` (Claude Code function-hook mod, ~2.9k lines), folded into this repository.
Decisions taken: one repository (sgx); the map is agent-neutral core; Claude Code is the primary target
and gets extras; Codex, fx and opencode wiring stays maintained and gets every core feature.

---

## 1. Why

sgx knows what the code **is**: symbols, callers, tests, history, concepts, documents, pull requests.
mind-map-mod shows what the agent is **doing** and what the human must **decide**: a mind map the agent
curates while it works, with a second screen showing focus, plan, decisions, ideas and risks.

Apart, each is half a product. The map has no grounding (topics point at file paths and Claude's prose),
and sgx has no place for intent, decisions or the human's answers. Together, every topic is anchored to
real symbols, every decision carries a blast radius, and every edit lights up the part of the map it
touches.

### Goals

1. One install, one server, one UI, one database.
2. The map is maintained by any agent sgx wires; Claude Code gets the richest experience.
3. Map content is grounded: anchored to symbol handles, checked like documents, staleness detected.
4. The human can steer from the page: answer decisions, accept ideas, freeze areas, ask side questions.
5. Nothing in the core depends on Claude Code.

### Non-goals

- Multi-user real-time editing or a hosted map (sharing is through the committed `.sgx/map.json`).
- Replacing sgx screens; `/map` joins them.
- Claude-only behaviour in `src/` outside `mod/`.

---

## 2. Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│ Claude Code mod  (mod/)                         Claude extras     │
│ model.fork side questions · branches · turn/plan/subagent state   │
│ concept suggestions · panes · compaction handoff                  │
└───────────────┬──────────────────────────────────────────────────┘
                │ imports src/core.ts (in process)
┌───────────────▼──────────────────────────────────────────────────┐
│ Agent surface  (src/mcp, src/claude/hook.ts, AGENTS.md)  all      │
│ map + map_inbox MCP tools · hooks mark topics · guard enforces    │
│ frozen topics · session-start prints inbox and open decisions     │
└───────────────┬──────────────────────────────────────────────────┘
┌───────────────▼──────────────────────────────────────────────────┐
│ Core  (src/core.ts, src/map/, src/db)                             │
│ graph · index · impact · check · context · map tables · events    │
└───────────────┬──────────────────────────────────────────────────┘
┌───────────────▼──────────────────────────────────────────────────┐
│ UI  (src/ui)  /map home screen + existing screens, one SSE stream │
└──────────────────────────────────────────────────────────────────┘
```

### Tiers

| Tier | Lives in | Available to |
|---|---|---|
| Core | `src/core.ts`, `src/map/`, `src/db` | everything |
| Agent surface | `src/mcp`, `src/claude/*`, AGENTS.md block | Claude Code, Codex, fx, opencode |
| Claude extras | `mod/` | Claude Code ≥ 2.1.287 |
| UI | `src/ui` | browser; extras render only when the mod reports connected |

### Repository layout after the merge

```
src/
  core.ts            new: library entrypoint
  map/               new: tree ops, anchors, staleness, render, seed, export
    map.ts
    anchors.ts
    stale.ts
    render.ts        ASCII + Mermaid (from mind-map-mod lib/mindmap.ts)
    seed.ts          from /flow architecture lens and docs
    inbox.ts
    events.ts
    cli.ts           sgx mindmap …
  mcp/tools.ts       + map, map_inbox
  claude/hook.ts     + map marking, frozen checks, inbox at session start
  ui/web/            + /map screen
mod/                 Claude Code mod (from mind-map-mod/mod), extras only
  src/framework/     defineFeature, mount, Kit (unchanged)
  src/features/      side, branches, session, concepts, handoff, explain, diagram
  register.tsx
docs/companion.md    this file
```

`mind-map-mod/mod/src/lib/feed.ts`, its Bun server and `.claude/codemap/*` storage are deleted.

---

## 3. Data model

Added in one migration (`src/db/migrations.ts`).

```sql
CREATE TABLE map_nodes (
  id            TEXT PRIMARY KEY,          -- n1, n2 … stable
  parent        TEXT REFERENCES map_nodes(id),
  position      INTEGER NOT NULL,          -- sibling order
  label         TEXT NOT NULL,             -- ≤ 5 words
  kind          TEXT NOT NULL,             -- topic|decision|idea|risk|task
  status        TEXT,                      -- per kind, see below
  note          TEXT,
  options_json  TEXT,                      -- decision: [{label, note, anchors}]
  chosen        TEXT,
  flags         TEXT,                      -- frozen|ask-first|suggested
  owner_agent   TEXT,                      -- claim, for multi-agent coordination
  created_epoch INTEGER, updated_epoch INTEGER,
  created_by    TEXT                       -- agent|human|seed|concepts
);

CREATE TABLE map_anchors (
  node   TEXT REFERENCES map_nodes(id) ON DELETE CASCADE,
  kind   TEXT NOT NULL,                    -- symbol|file|concept|document|option
  target TEXT NOT NULL,                    -- handle, path, concept id, doc path
  body_hash TEXT,                          -- symbol body when anchored (staleness)
  PRIMARY KEY (node, kind, target)
);

CREATE TABLE map_events (
  id INTEGER PRIMARY KEY, at INTEGER, session TEXT, agent TEXT,
  node TEXT, type TEXT, payload_json TEXT  -- add|update|move|remove|focus|decide|touch|edit
);

CREATE TABLE map_inbox (
  id INTEGER PRIMARY KEY, at INTEGER, node TEXT,
  kind TEXT,                               -- answer|accept|reject|ask|steer|approve
  text TEXT, status TEXT                   -- pending|delivered|done
);
```

Statuses: decision `open|decided` · idea `proposed|accepted|rejected` · risk `open|resolved` ·
task `todo|doing|blocked|done` · topic none.

`map_events` replaces mind-map-mod's snapshots and feeds the history scrubber, replay, effort and recall.

Committed form: `sgx mindmap export` writes `.sgx/map.json` (nodes + anchors, no events). `sgx mindmap import`
loads it. `init` imports it when present, so a cloned repository opens with its map.

---

## 4. Core library (`src/core.ts`)

One entrypoint that the mod, UI and tests import. No CLI shell-outs anywhere in the companion.

```ts
export { openGraph } from "./db/graph"
export { find, search, outline, show } from "./lookup"
export { impact, tests, check } from "./analysis"
export { pack as context } from "./context/pack"
export { openMap, type MapNode, type MapEvent } from "./map/map"
export { subscribe } from "./ui/events"   // epoch + map + agent events
```

Every function takes a graph handle; nothing reads global state. The existing CLI is rewritten to call
these exports, so the CLI and library cannot drift.

---

## 5. Map core (`src/map/`)

- **Tree ops** — immutable add, update, move, remove, focus; ports `lib/mindmap.ts` and its tests.
  Node addressing by id (`n3`), unique label, or path (`Framework / Kit`).
- **Anchors** — `add`/`update` accept `symbols`, `files`, `concepts`, `documents`. Labels resolve through
  `find`; an ambiguous name is refused with candidates. File anchors also expand to the file's symbols
  for impact and tests.
- **Staleness** — when an anchored symbol's body hash changes, the node is flagged `changed`. When a
  symbol is removed, the anchor is flagged `dangling`. `sgx check` reports both, like outdated documents.
  Replaces mind-map-mod's model-based outdated-note check; the model rewrite of the note stays as a
  Claude extra that runs only on flagged nodes.
- **Render** — ASCII tree, Mermaid, and compact text for prompts (budgeted like `sgx mindmap`).
- **Seed** — first map from the `/flow` architecture lens: module containers become topics, entry
  symbols become anchors. Existing documents with front matter become topics; ADRs become decided nodes.
- **Limits** — ≤ 5 words per label, warn above ~6 children, max depth 5. Enforced in tool responses.

---

## 6. Agent surface

### 6.1 MCP tools

`map` — always-loaded (`_meta["anthropic/alwaysLoad"]`) next to `find`, `search`, `outline`, `show`.

```jsonc
{
  "action": "view|add|update|remove|move|focus|decide|claim|release",
  "node": "n12 | label | A / B",
  "label": "…", "parent": "…", "note": "…",
  "kind": "topic|decision|idea|risk|task", "status": "…",
  "options": [{ "label": "…", "note": "…", "symbols": ["…"] }],
  "chosen": "…",
  "symbols": ["handle|name"], "files": ["path"], "concepts": ["…"], "documents": ["…"]
}
```

Responses are short text plus the affected subtree, and include anchor resolution and staleness.

`map_inbox` — `{ action: "list" | "ack", id? }`. Returns pending page answers, accepted ideas,
approvals and steering messages. Non-Claude agents rely on it; Claude receives the same items through
the mod as prompt context.

### 6.2 Hooks

| Hook | Added behaviour |
|---|---|
| `session-start` | prints open decisions waiting on the human, pending inbox, current focus, compact map (budgeted) |
| `pre-edit` | names the topic being edited; blocks when the topic is `frozen`; asks the page when `ask-first`; warns on scope creep |
| `post-edit` | marks anchored topics touched/changed, emits map event, runs `check` (already) |
| `post-read` | records reads per topic for the live feed and effort |
| `post-shell` | detects test runs and attaches results to tasks anchored to the tested symbols |
| `pre-compact` / `session-start: compact` | handoff: re-injects open decisions, doing tasks and focus |

### 6.3 Instructions

The MCP server instructions and the AGENTS.md block gain one short paragraph: maintain the map with
`map`; anchor topics to symbols; record decisions with options; ideas and risks as kinds; check
`map_inbox` at the start of a task. Static text only, so prompt caching holds; changing data arrives as
hook context.

### 6.4 Per-agent support

| Capability | Claude Code | Codex | opencode | fx |
|---|---|---|---|---|
| `map` tool | ✓ | ✓ | ✓ | ✓ |
| Inbox delivery | live (mod) | `map_inbox` + session start | plugin + `map_inbox` | `map_inbox` |
| Edit/read marking | hooks | hooks | plugin | MCP only |
| Frozen topics enforced | guard | guard | plugin guard | instructions only |
| Turn status / now bar | mod | partial (hooks) | partial (plugin) | — |
| Plan / subagents | mod | — | — | — |
| Side questions, branches | mod | — | — | — |

---

## 7. UI

### 7.1 `/map` screen

Ported from mind-map-mod's browser app onto `src/ui/web` (React, Tailwind, TanStack Router/Query).

- **Map** — balanced mind map, `L` toggles left-to-right tree. Kinds styled distinctly; agent focus halo
  and trail; Follow (`.`); changed-dot on touched topics; `⑂n` on topics with branches.
- **Topic panel** — node note and anchors, plus sgx data for its anchors: callers, callees, covering
  tests, impact, co-change, PRs in flight, owners, notes, hotspot score. Changes section with per-file
  diff since HEAD.
- **Needs you** — open decisions (click an option), ideas (Accept / Dismiss), risks, approvals for
  `ask-first` edits, and terminal questions.
- **Timeline** — per request: prompt, reads, runs, map changes, answer.
- **Now bar, plan card, composer, branches** — shown only when the mod is connected.
- **Lenses** — Changed, Heat (churn × complexity), Owners, Coverage, Effort, Frozen.
- **History scrubber** — replays `map_events`.
- **Palette** — `⌘K` jumps to a topic or runs an action, consistent with the existing sgx palette.

`/map` is the landing screen when a map exists; otherwise `/` as today, with a "Seed map" button.

### 7.2 Cross-links

Every symbol, file and PR in the topic panel links to `/symbol`, `/file`, `/github/:number`. Those screens
gain a "On the map" chip linking back to the topics that anchor them.

### 7.3 Events

One SSE stream (`/api/events`) carries:

```jsonc
{ "type": "epoch", "repo": "…", "epoch": 12, "changed": [] }        // existing
{ "type": "map",   "repo": "…", "event": { /* map_events row */ } }
{ "type": "agent", "repo": "…", "status": "working|needs-you|idle", "step": "Reading src/auth.ts" }
{ "type": "plan",  "repo": "…", "items": [], "agents": [] }
{ "type": "feed",  "repo": "…", "entry": {} }
```

New endpoints: `GET /api/map`, `GET /api/map/node/:id`, `POST /api/map/node` (human edits),
`POST /api/map/inbox`, `GET /api/map/events?since=`. Writes are POST only, bound to 127.0.0.1 as today.

---

## 8. Claude Code mod (`mod/`)

Kept from mind-map-mod, rebuilt on `src/core.ts`:

| Feature | Notes |
|---|---|
| Framework (`defineFeature`, `mount`, Kit) | unchanged |
| Session state | turn status, plan (TodoWrite/Task), subagents, focus; pushed as `agent`/`plan` events instead of `session.json` |
| Inbox routing | page asks go to a side fork, a branch, or the next main turn; request ids round-trip |
| Side questions | `$.model.fork`; answers filed on the node; new ideas/risks added as nodes; receive a `context` pack for the topic |
| Branches | read-only Explore subagents per topic or decision option; writable worktree variant; Adopt hands to main |
| Goal card | pinned goal, plan, branches, step badges |
| Concept suggestions | cheap model after each answer, deduped, max 4 pending; also proposes anchors from sgx concepts |
| Note rewrite | only for nodes `stale.ts` flagged; Use it / Keep mine |
| Compaction handoff | on compaction, re-inject open decisions, doing tasks, focus |
| Explain, Diagram | kept as tools; Diagram reads graph edges from core instead of guessing |
| Tour | updated to cover `map` with anchors |

Removed: Bun server, `feed.ts`, `.claude/codemap/` storage, activity observer (hooks cover it), demo
script (replaced by `sgx demo` opening `/map`).

`sgx init --claude` installs the mod alongside MCP, hooks and guard. `/map` in Claude Code opens the UI.

---

## 9. Feature mapping (mind-map-mod → sgx)

| mind-map-mod | Becomes |
|---|---|
| `lib/mindmap.ts` | `src/map/map.ts`, `render.ts` |
| `lib/diagram.ts` | `mod/` Diagram, edges from graph |
| `lib/explain.ts` | `mod/` Explain, ranges via `show` |
| `lib/feed.ts` | `src/watch/feed.ts` |
| Bun server (SSE, inbox, port 4790+) | `src/ui/server.ts` (port 4817+) |
| Browser app | `src/ui/web` `/map` |
| `.claude/codemap/map.json` | DB + `.sgx/map.json` export |
| `session.json` | `agent`/`plan` events |
| snapshots | `map_events` |
| outdated-note model check | `stale.ts` + optional rewrite |
| per-topic changes view | topic panel Changes section |
| typed nodes, focus, decide | unchanged semantics, MCP `map` tool |

Migration: `sgx mindmap import .claude/codemap/map.json` converts an old map; file anchors are resolved to
symbols where possible.

---

## 10. Feature catalogue

Every proposal, with its scope.

### v1 (ships with the merge)

| # | Feature | What it does |
|---|---|---|
| 1 | Merge | Everything in sections 2–9 |
| 2 | Decisions become ADRs | Deciding writes `docs/decisions/<slug>.md` with front matter governing anchored files; `check` warns on drift |
| 3 | Gated task completion | A task anchored to symbols cannot be `done` until `check` is clean and covering tests passed this session |
| 4 | Compaction handoff | Open decisions, doing tasks, focus re-injected after compaction |
| 5 | Frozen / ask-first topics | Guard blocks or asks before edits to anchored files |
| 6 | Seed from flow and docs | First map from architecture lens; READMEs/ADRs as topics and decided nodes |

### v2 candidates

| # | Feature | What it does |
|---|---|---|
| 7 | Decision blast radius | Options carry anchors; impact and tests shown per option |
| 8 | Automatic risks | Untested, hot or single-owner topics appear as risks |
| 9 | Lenses | Heat, owners, coverage, effort, frozen |
| 10 | Concept anchors | Semantic pass suggests symbols for a topic |
| 11 | Scope-creep warning | Edits outside the task's declared topics warned and flagged |
| 12 | Run topic tests | One button runs covering tests; results on the node |
| 13 | Context packs for side work | Side questions and branches get budgeted packs |
| 14 | PR review on the map | PR lights touched topics, risks and reviewers per topic |
| 15 | Session replay | Scrub focus, edits and decisions over time |

### Backlog

| # | Feature | What it does |
|---|---|---|
| 16 | Session memory | `recall` answers from decided nodes and map events |
| 17 | Per-topic usage | Telemetry shows where the agent rereads or burns tokens |
| 18 | Effort per topic | Turns, tokens, edits per area |
| 19 | Multi-agent claims | Sessions claim topics; conflicting edits warned; worktree lanes |
| 20 | Graph questions on the map | "Where does billing touch auth" highlights the path |
| 21 | Workspace maps | One map across repos via cross-repo imports |
| 22 | Map diff in CI | Action comments topics touched, decisions, risks on each PR |
| 23 | Onboarding tour | Generated walk with context packs per stop |
| 24 | Phone PWA + push | Answer decisions away from the desk |
| 25 | Share and export | Read-only map or decision log as doc/Mermaid |
| 26 | Guard events in feed | Show when the agent fights the graph |

---

## 11. CLI

```
sgx mindmap                              ASCII tree with kinds, staleness, flags
sgx mindmap show <node>                  node, anchors, callers, tests, impact
sgx mindmap decisions [--open]           decisions and their state
sgx mindmap risks [--open]
sgx mindmap add <label> [--parent] [--kind] [--symbol …] [--file …] [--note]
sgx mindmap decide <node> <option>
sgx mindmap freeze <node> [--ask]        frozen or ask-first; unfreeze to clear
sgx mindmap seed [--flow] [--docs]
sgx mindmap export [> .sgx/map.json]
sgx mindmap import <file>                also converts .claude/codemap/map.json
sgx mindmap events [--since <epoch>]
```

All accept `--json`, `--root` and scope flags like other commands.

---

## 12. Usage

```sh
bunx sgx.sh init --claude        # index, MCP, hooks, guard, Claude mod; seeds the map
bunx sgx.sh ui                   # opens /map
```

**Claude Code.** Work as usual. Claude anchors topics, records decisions with options, flags risks and
ideas. The page shows its focus, plan and subagents. Click an option to answer; Accept an idea to send it
as the next step; `S` asks a side question on a forked session; `B` explores a branch; freeze a topic to
keep Claude out of it. Click any topic for callers, tests, impact and PRs.

**Codex, opencode, fx.** Same map, same tool, same page. Page answers arrive through `map_inbox` and at
session start. No side questions, branches, or plan card.

**Scripts and CI.** `sgx mindmap --json`, `sgx mindmap decisions --open`, `sgx check` (includes stale anchors and
decision drift).

---

## 13. Testing

- **Unit** (`bun test`) — tree ops (ported), anchor resolution, staleness on body change and removal,
  seed from fixture, export/import round trip, ADR generation and drift, gated completion.
- **MCP** — `map` and `map_inbox` through the existing MCP harness, per agent config.
- **Hooks** — pre-edit frozen block and ask-first, post-edit marking, session-start inbox, compaction handoff.
- **UI** — API tests for new endpoints; browser check of `/map` against `test/fixtures/mini`.
- **Mod** — `claude plugin test mod`: side, branches, session events, inbox routing (ported from 21 tests).
- **E2E** — `scripts/e2e.ts`: init, seed, agent edit marks a topic, decision answered from the API,
  answer reaches `map_inbox`.

Focus on critical paths and edge cases; do not duplicate engine coverage.

---

## 14. Milestones

| # | Deliverable | Est. |
|---|---|---|
| 1 | `src/core.ts`, migration, `src/map/` (tree, anchors, staleness, render, scopes), unit tests | 4 d |
| 2 | MCP `map`/`map_inbox`, hooks, instructions, AGENTS.md, per-agent tests | 2 d |
| 3 | `/map` screen, events, endpoints, cross-links | 4 d |
| 4 | `mod/` on core, `init --claude` installs it, seed from flow/docs | 2 d |
| 5 | v1 features 2–5 (ADRs, gated tasks, handoff, frozen) | 3 d |
| 6 | Import converter, README, docs, e2e, demo | 1 d |

Total ≈ 16 days. Each milestone ends green on `bun test`, `typecheck` and the e2e script.

---

## 15. Risks

| Risk | Mitigation |
|---|---|
| Binary size grows (already ~82 MB) | `/map` lazy-loaded like `/flow`; no new heavy deps |
| Map tool adds schema cost per session | Keep schema small; measure with `docs/ab.md` method |
| Agents ignore the map without Claude's mod | Seeded map + session-start digest; measure via telemetry |
| Anchors churn on refactors | Handles survive body edits; dangling flagged, not deleted |
| Two hook systems collide in Claude Code | One handler per event in `src/claude/hook.ts`; mod uses function hooks only for extras |
| Mod engine API changes | Mod isolated in `mod/`; core unaffected |

## 16. Resolved questions

1. **Scope: all levels from v1.** Each repository keeps its own map in its `graph.db`. Project and
   workspace maps live in the registry DB above them; their nodes may anchor to symbols in any member
   repository (anchor target prefixed `repo:`). Repository topics can be linked into a project or
   workspace map as references, not copies. Every `sgx mindmap` command and `/api/map` endpoint takes the
   standard scope flags (`--repo`, `--project`, `--workspace`, `--all`); `/map` gets the repository
   switcher plus a scope toggle.
2. **Commit `.sgx/map.json` by default.** `.sgx/.gitignore` ignores `graph.db` but not `map.json`, so
   teammates and fresh clones open with the map. Export runs on every map change (debounced) with stable
   key order, so diffs stay readable. Project/workspace maps export to the registry folder. Opt out with
   `"map": { "commit": false }` in `sgx.json`.
3. **ADR path is configurable, default `docs/decisions/`.** `sgx.json` key `map.decisionsDir`. If the
   repository already has `docs/adr/` or `adr/`, init detects and uses it.
4. **`ask-first` blocks until answered, no timeout.** The agent is told the edit is pending approval and
   to continue other work; the page shows it in Needs you, and a push/terminal notice fires. Optional
   `map.askFirstTimeoutMinutes` in `sgx.json` turns a timeout into an automatic allow for people who
   want it.

## 17. As built

Where the implementation departs from the plan above, and why.

- **Names.** `sgx mindmap` already prints the token-budgeted repo map, so the companion CLI is
  `sgx mindmap`. The MCP tool is `mindmap`; the inbox is two of its actions (`inbox`, `ack`) instead
  of a second tool, which keeps the always-loaded schema at ~870 bytes (`sgx mcp --schema-cost`).
  `freeze`, `unfreeze` and `approve` are not in the tool's enum: they are the human's controls.
- **The mod talks HTTP, not in-process.** The mod runs inside Claude Code's engine, where `bun:sqlite`
  is not available and `$.process.run` is the only way out. It finds `sgx ui` through `.sgx/ui.json`
  (written by the server, removed on stop), starts it if needed (`/mindmap`), and speaks to
  `/api/agent/*` with curl. `src/core.ts` remains the library entrypoint for Bun consumers and tests.
- **Session state lives with the mod.** The mod keeps the turn/plan/branch session in its plugin store
  (the reducers from mind-map-mod, unchanged) and pushes it to `agent_state`; the page reads it. The
  timeline is `agent_feed` (newest 200).
- **Schema.** Migration 19 is the map tables; migration 20 adds `agent_state`, `agent_feed`, node
  `doc`/`mermaid`/`proposed_note` and inbox `payload`. The registry applies the same SQL on open and
  adds missing columns, since it has no migration table.
- **Requests.** Page requests are inbox rows of kind `request:<kind>` with a JSON payload. The mod
  claims them every ~1.5 s (which also marks it connected); without the mod, main-loop requests stay
  readable to any agent through `mindmap inbox` and the session-start digest. Side and branch
  requests are refused with 409 when no mod is connected.
- **Gated completion everywhere.** Only Claude Code and Codex hooks see shell commands, so with no
  passing run recorded since the last edit the gate runs the covering test files itself (runnable by
  name, up to six, via the repository's test command) and records them. fx and opencode get the gate
  without a hook.
- **History** is `snapshot` rows in `map_events` (exported map per finished turn, newest 60).
- **Live updates.** `/api/events` polls a fingerprint of the map, feed, state and inbox every 400 ms
  and sends a named `map` event, so screens that only follow epochs are unaffected.
- **Page.** `/map` ships the lenses All, Decisions, Ideas, Risks, Changed and Guarded (frozen or
  ask-first); the topic panel shows anchors, callers, tests, documents and the diff since HEAD, and
  prototype branches open their full worktree diff (`map/branch-diff`). Not built yet: the Heat,
  Owners, Coverage and Effort lenses, callees/co-change/PRs/owners in the panel, and "On the map"
  chips on `/symbol` and `/file`. `/` stays the overview.
- **Dev server.** Bun 1.4's HMR bundle of TanStack router breaks every screen, so `sgx ui` from
  source runs without HMR; `SGX_HMR=1` (set by `bun run dev`) turns it back on.
- **Not built:** v2 and backlog items (§10, #7–26) beyond what v1 needed.
