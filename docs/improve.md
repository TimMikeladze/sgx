---
title: Self-improvement
description: How `sgx improve` reads its own telemetry and the agent's transcripts, finds where sgx was worked around, and rewrites the guidance agents receive
owner: T14
covers: src/improve, src/mcp/instructions.ts, src/claude/hook.ts
---

# Self-improvement

`sgx usage` (docs/telemetry.md) answers *how sgx was used*. It cannot answer the question that
matters more: **what did the agent do instead?** An agent that never calls sgx looks perfect there —
no errors, no latency, no cost.

The answer is in the agent's own transcript. Claude Code and Codex write every tool call they make
to disk, including the `grep -rn`, the `cat src/foo.ts`, the `find . -name`. Those are the calls sgx
exists to replace, and each one is measurable: the transcript records the result the agent received,
so the tokens it cost are a count, not a guess.

`sgx improve` joins the two, ranks what it finds, and — with `--apply` — rewrites the guidance the
next agent session is given. That is the loop: measure the workaround, then change the instruction
that allowed it.

## Sources

Both are local, and nothing read here ever leaves the machine.

| Source | What it gives |
| --- | --- |
| `tool_calls` / `tool_sessions` in `.sgx/graph.db` | Every sgx call: tool, arguments, outcome, latency, tokens returned, ledger savings |
| Agent transcripts | Every call the agent made *at all*, sgx or not, with the size of each result |
| `.sgx/launch.jsonl` | sgx calls the shell never ran, logged by `sgx hook post-shell` — no sgx process started, so telemetry has no row for them |

Transcripts are found by root, never by scanning the whole home directory:

- **Claude Code** — `~/.claude/projects/<slug>/*.jsonl`, where `<slug>` is the repository's absolute
  path with every character outside `[A-Za-z0-9]` replaced by `-`. One file per session, JSONL, one
  message per line; tool calls are `tool_use` blocks in an `assistant` message and their results are
  `tool_result` blocks in the next `user` message.
- **Codex** — `~/.codex/sessions/**/*.jsonl`, filtered to sessions whose recorded `cwd` is the
  repository.
- **opencode** — one SQLite store, `$XDG_DATA_HOME/opencode/opencode.db` (default
  `~/.local/share/opencode/opencode.db`): `session.directory` picks this repository's sessions, and
  each `part` whose JSON `type` is `tool` is a call, with `state.input` and `state.output`.
- **fx** — `~/.fx/sessions/<id>/events.jsonl`, one event log per session. fx 0.0.10+ names the
  `workspace_root` in `session.json` beside it and logs `tool_call` / `tool_result` events (the shell
  tool is `shell`); earlier logs named it in a `session_started` event and carried tool steps in
  `history_turn_committed` turns. Both are read (docs/fx-testing.md keeps a recorded one). fx run by the harness uses `--no-save` and leaves no log; the
  PATH shims' own log (`.sgx/shims.jsonl`, docs/guard.md) measures those runs instead.

opencode's and fx's tool names are mapped to Claude Code's (`bash`/`run_command` → `Bash`,
`read`/`read_file` → `Read`, `sgx_outline` → `mcp__sgx__outline`), so one classifier reads all four.

Reading is bounded: the newest `MAX_FILES` (24) sessions, `MAX_BYTES` (32 MiB) each, parsed line by
line and discarded. A malformed line is skipped, never fatal. Transcripts are read, never written.

## What counts as displacement

A tool call is *displaced* when sgx indexes the repository and has a tool that answers the same
question more cheaply. The mapping is deliberate and small — a wrong accusation is worse than a
missed one, so anything ambiguous is left alone:

| The agent did | sgx tool | Not counted when |
| --- | --- | --- |
| `grep` / `rg` / `ag` / `git grep` over the repo, or the `Grep` tool | `search`, `where`, `find` | It greps a file outside the repo, or a build artifact |
| `find <dir> -name` / `Glob` | `find`, `outline` | The pattern is not a source file |
| `cat` / `head` / `tail` / `sed -n` / `Read` of an indexed source file | `show`, `outline` | The file is not in the index (generated, ignored, binary), the line sits in a heredoc body, or a `cd` left the repository |
| `ls` of an indexed source directory | `outline` | The directory holds no indexed files |

Each displaced call carries the size of the result the agent actually received, so the report totals
real tokens rather than a model of them. Beside it stands what sgx itself charged per call for the
covering tool over the same window. Both numbers are measured; the report prints them side by side
and does not compute a saving out of them, because the questions are not identical.

Two kinds of call are not displaced. A call the guard refused (Claude Code's transcript marks the
result as an error carrying the guard's advice) cost the agent only that advice, so it is counted
apart as `guardedCalls` — an attempt stopped, not a leak. And a `Read` with a range that returned no
more than ~250 lines is what the guard asks for, so it is left out.

## Budget

Above the findings, `sgx improve` prints where every token went, per agent: shell reads of code, of
docs and config, of other repositories; sgx's own answers; test output; and the edits the agent had
to *write* (marked ✎: `Edit`, whole-file `Write`, and heredoc or `sed -i` edits through the shell).
Rows are per agent, so a leak on one agent shows up on its own. Below them: `show` priced per handle
against the median shell read of code it replaces; `edit output p50`, the median output tokens of
one edit by the way it was written (`sgx edit`, shell edit, `Edit`, `Write`: P3's measure); and,
when the PATH shims have run, what they denied and allowed per agent. `--json` carries every row
(docs/token-budget.md P9).

## Findings

One ranked list, worst first. Every finding names the evidence and one concrete action.

| Finding | Raised when | Action it proposes |
| --- | --- | --- |
| `displaced` | The agent used grep/read/find where an sgx tool covers it | Tighten the routing line; the guidance block names the exact habit and its measured cost. Where a hook or plugin can run, the guard (docs/guard.md) now blocks the habit outright. A plain read of JSON, YAML or TOML is not counted: the guard leaves it to the shell too |
| `launch` | A shell line meant to run sgx that never launched it (`(eval):1: no such file or directory: …`), from transcripts and `.sgx/launch.jsonl`, one per session and command; counts the displaced reads the agent made in that session afterwards | Put sgx on PATH as `sgx` and re-run `sgx init --global` (docs/guard.md, "When an sgx call never runs"); `--apply` tells agents to run it inline and retry |
| `unguarded` | A displaced shell call that today's guard (docs/guard.md) would still let through | Close the hole in `decide` (`src/claude/guard.ts`), or install the hook where the agent ran |
| `reach` | Shell reads of one other repository cost over 5k tok, and it is not registered with an index | `sgx repo add <path>` and index it there: `search`, `show`, `outline` and the guard then answer for it (docs/token-budget.md P7) |
| `unused` | The repository is indexed, the agent was busy, and sgx was barely called | Check the MCP server is actually wired (`sgx init`) |
| `failing` | The same sgx error keeps recurring | Fix the tool's description — a repeated `needs a target` is an instruction problem, not an agent problem |
| `repeat` | Identical arguments asked more than once in a session | The ledger or the instructions should stop the second ask |
| `costly` | One tool returns a large share of all tokens | Tune that tool's defaults (budget, limit, level) |
| `slow` | A tool's p95 is high enough that an agent would rather grep | Fix the latency before the routing |

`repeat`, `costly` and `slow` skip plumbing (`PLUMBING`: `hook`, `guard`, `shims`, `init`, `build`, `loop`, `enrich`, `hunt`, `index`, `repo`, `trace`). A hook runs with the same arguments on every tool call by design, and a build or a hunt is a long job (a hunt's time is the test rounds it runs; its ranking is under a second), so neither is something an agent waits on or asks twice.
| `stale` | `where` is being called with no semantic layer, or a stale one | `sgx enrich` |

## The loop: `--apply`

`sgx improve --apply` writes `.sgx/instructions.md`: a generated block, regenerated in full each
time, holding one line per finding worth telling an agent — with the measured number in it, because
a number is what changes behaviour:

```text
<!-- generated by `sgx improve --apply` · 2026-09-20 · do not edit -->
Learned in this repository from 10 sessions:

- Do not read a source file whole to find something in it: 196 whole-file reads here cost ~152k tok. `show` / `outline` answer the same question.
- Do not grep this repository: 145 searches here cost ~37k tok. `where` / `find` answer the same question.
- `impact` keeps failing with: impact needs a target (handle, path#name, name or file) or diff=true
```

Two places pick it up, both already the places an agent is told about sgx:

- `createMcpServer` appends it to `INSTRUCTIONS`, so the next MCP session starts with it.
- `sgx hook session-start` prints it under the repo map, for clients that ignore server instructions.

A `keeps failing` line is only written while the failure is live: once its tool has run clean
`FIXED_AFTER` (10) times since the error last happened, the error stays in `sgx usage` but leaves the
guidance, so a fixed bug does not keep warning every future session.

Both read the file if it is there and carry on unchanged if it is not. The block is capped
(`GUIDANCE_MAX`, 1,200 characters) because it is paid for on every session, and it is a file in the
repository's `.sgx` directory so a human can read, delete, or commit it.

## Surfaces

- `sgx improve` — the ranked report with its evidence.
- `sgx improve --apply` — the same, and writes `.sgx/instructions.md`.
- `sgx improve --json` — the whole report.
- Exit 1 means there is something to act on, exit 0 that there is not — a finding, not a failure,
  the same convention the rest of the CLI uses (docs/telemetry.md).
- Flags: `--since 24h|7d`, `--no-transcripts` (telemetry only).

## Not in scope

Sending anything anywhere; rewriting the tool implementations; judging the *content* of prompts or
code. `improve` reads how tools were called, not what was said — and the only thing it ever writes is
one generated file inside `.sgx`.
