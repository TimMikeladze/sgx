# What sgx is today, and what the evidence says

Read on 2026-10-18 at commit `d47c9e3`. Numbers come from this checkout, its own `.sgx/graph.db`, the
A/B write-ups under `docs/ab/` and `docs/transparent.md`, and the local Claude Code and Codex
transcripts for this repository. Where a number is from a benchmark it says how many runs.

## The product as built

sgx indexes a repository into SQLite with tree-sitter and answers questions about it in symbols:
find, outline, show, a token-budgeted context pack, callers and tests for a change, and an edit-time
check. Around that engine it grew:

| Surface | Size |
|---|---|
| TypeScript in `src/` and `mod/src/` | 51,620 lines, 58 test files |
| CLI | 41 public commands, about 102 entry points counting subcommands |
| MCP | 21 tools, 7,589 B of schema (~1,900 tok) when all are listed |
| Web UI | 15 top-level destinations, 4 different graph renderers |
| Database | 55 tables in one `graph.db`: engine, git, GitHub, concepts, recall, telemetry, map, agent feed |
| Knowledge stores | notes, mind map nodes, ADRs, documents with `covers:`, concepts, summaries, recall |
| Agent wiring | Claude Code (plugin and hooks), Codex, opencode, fx; four modes: classic, transparent, auto, push |
| README | 111 KB |

## What agents actually do with it

This repository is wired with sgx and has been worked on by Claude Code, Codex, opencode and fx.
`sgx usage` over the last 27 days, 81 sessions:

```text
sgx usage · 758 calls · 81 sessions · 27d ago → 1s ago
tool       calls  err
hook         624    —
guard         50    —
mindmap       24    —
outline        4    —
show           3    1
context        4    4
find           1    1
search         1    1
```

624 of 758 calls are hooks that fire on their own. Agents asked sgx something on purpose about a
dozen times in four weeks, and `context` failed every time it was called. Over the same period
`sgx improve` counted 146 whole-file reads (~185k tok) and 217 greps (~74k tok) by the same agents in
the same repository. This session's agent did the same thing: the sgx MCP tools were not loaded, so
it read the code with `cat` and `grep`.

The A/B harness says the same with more control. In classic mode (55 runs) agents called `search` 121
times, `show` 43, `outline` 17, `find` 9 and `edit` 2. They never called `where`, `context`, `impact`,
`check`, `verify_edit`, `recall` or `status`. Those seven tools are the ones that carry sgx's
distinctive analysis.

## What the benchmarks found

All runs are Sonnet through `claude -p`, judged blind against a checklist.

| Setup | Result against plain Claude Code |
|---|---|
| Classic: MCP tools, map, guard denies grep and long reads | +17% cost on narrow tasks in this repo, +13% on shop-mcp |
| Guard denial on Payload (9,142 files, 9 tasks) | 110 turns against 89 |
| Guard nudge on Payload | 137 turns against 89 |
| Push hooks on Payload, n=3 | 313 turns against 304, $6.46 against $5.95, score 8.9 against 9.3 |
| Auto mode on wide tasks, n=2 | 66 turns against 115, 1 Read against 53 |

The cost of a run is roughly turns times the context resent on each turn; 90% of tokens are cache
reads. Anything sgx adds to every turn is paid on every turn, and every refusal costs at least one
more turn because the agent retries the call another way. The one repeated win was a brief naming
files the prompt didn't mention during a refactor (19 turns down to 11 to 16). The verdict written in
the removed harness plan holds up: structure handed to an agent does not reduce turns on tasks the
agent can already do.

What the benchmarks never tested is everything an agent cannot get by reading the code: why it is
the way it is, what was decided and rejected, what broke last time, what another agent is doing in
the next worktree, and whether the change it just made was verified.

## What happened to knowledge

The knowledge features have no data in the author's own repository:

| Store | Rows here |
|---|---|
| `notes` | 0 |
| map nodes | 54, all `topic`, all seeded from directories; 0 decisions, risks, ideas or tasks |
| concepts | requires paid enrichment; the Concepts page opens on "0 of 2,500 symbols judged" |

The session-start hook in this session injected the map: 54 nodes rendered as directory names with
file and line counts (`ui [n1]: 72 files · 10737 lines`). That is structure the agent can get from
`ls`, paid in context on every turn.

The stores also overlap. A free-text remark that goes stale when a symbol's body changes exists three
times (notes, map node notes, ADRs) with different staleness rules. A settled map decision writes an
ADR, the documents layer indexes the ADR, and `mindmap seed` turns it back into a second decision
node. "Concept" means a semantic vocabulary entry, an unvalidated map anchor kind, and a topic node
suggested by the mod. Notes live only in `graph.db`, so `sgx eject` deletes them and no teammate ever
sees them. The committed `.sgx/map.json` drops body hashes, provenance and ids on export, and import
re-anchors to the current code, so a fresh clone cannot see that anything went stale.

Handles hash the path, so a rename or move orphans every note and anchor on that symbol. The indexer
already detects moves by body hash but nothing carries knowledge across.

## What the UI leads with

The home screen opens on eight metric tiles (files, symbols, edges, tests linked, co-change pairs,
dead exports, cycles), an index-activity histogram, edge-confidence buckets and tokens per fidelity
level. The map opens on a mind map that mirrors the directory tree; the inspector for the root says
"No explanation yet". Side questions, branches and most map actions need the Claude Code mod. The
review value the README leads with (`impact --diff`, `check`) has no screen; blast radius shows only
per PR and per symbol.

None of the 15 destinations answers the three questions a developer brings: what does this project
do, what are the agents doing right now, and is this change safe to merge.

## What is solid

The engine is good and worth keeping almost as is:

- The parse layer never throws, embeds 11 grammars, and falls back inline when a worker dies.
- Indexing is incremental and keeps symbol ids across edits, re-resolves only affected references, and
  records a change feed with move detection.
- The resolver's tiered confidence (1.0 import binding, 0.9 same scope, 0.5 unique name, 0.2
  ambiguous) is documented and tested.
- `impact` walks callers to depth 3 with path confidence, then adds tests, co-change and covering
  documents. `check` finds removed exports that still have importers and signature changes with
  callers outside the diff.
- Git mining gives churn, co-change and per-file ownership from one `git log` pass.
- Body-hash staleness is the right primitive for knowledge that should be re-checked when code moves.

Known defects to fix on the way, not carry forward:

- `verify-edit` reports success when tests and the type-check were skipped (`src/analysis/verify.ts:119`,
  asserted in `verify.test.ts:27`). An untested change prints "verified".
- Every diff is against HEAD. There is no merge-base, so a committed feature branch shows no change to
  `impact --diff`, `check`, `tests` or `verify-edit`. Deleted files show no blast radius.
- `tests` edges are 3-hop static reachability and are 48% of all edges (11,874 of 24,818).
- Every CLI command runs a full refresh first, including git ls-files, a stat of every file and a
  flavor rescan.
- `parseFlags` turns a mistyped `--flag` into a silent boolean.

## What the wider field is doing

Coding agents now write most of the code in teams that use them, and several run at once in separate
worktrees or in the cloud. Two things follow.

Review is the bottleneck. Qodo's 2026 survey of 500 developers and 300 engineering leaders ranked
reviewing and validating AI-generated code as the top delivery bottleneck; Sonar's 2026 survey of
1,100 developers found 38% say AI code takes more effort to review than a colleague's. Understanding a
change costs what it always did.

Agent memory is converging on Markdown in the repository. AGENTS.md, CLAUDE.md, `.cursor/rules` and
Codex's memories are all files an agent reads. A single instructions file works for a small repository
and does not scale: everything in it is paid on every turn whether it applies or not. The projects
that scale it split knowledge into small scoped documents retrieved when relevant.

Agent hosts now expose enough events to observe work without owning the agent. Claude Code documents
about 30 hook events, including `PreToolUse` and `PostToolUse` with `additionalContext`, `Stop` and
`SubagentStop` with `last_assistant_message`, `TaskCompleted` (which can block), `asyncRewake`
background hooks, and `http` hooks that POST to a local server. Codex has `SessionStart` (startup,
resume, compact, fork) and tool hooks. The transcripts on disk carry every prompt, tool call and
result.

## Conclusion

sgx competes with `grep` and `cat` on the one job agents already do well, and loses or ties. The
evidence-backed value is elsewhere: knowledge an agent cannot read off the code, a record of what each
agent did, and a review of a change against callers, tests and what the team decided. Those exist in
sgx today as side features with no adoption. The redesign in [design.md](design.md) makes them the
product and moves the code graph underneath as the engine that anchors knowledge and computes impact.

Sources for the survey figures: [Qodo, State of AI Code Quality 2026](https://www.qodo.ai/?p=22117),
[Sonar, State of Code 2026](https://www.sonarsource.com/blog/state-of-code-developer-survey-report-the-current-reality-of-ai-coding/),
[Addy Osmani, Agentic code review](https://addyosmani.com/blog/agentic-code-review/),
[Claude Code hooks reference](https://code.claude.com/docs/en/hooks).
