---
title: Usage telemetry
description: How every sgx tool call is recorded, and how `sgx usage` and the Usage screen read it back
owner: T13
status: active
covers: src/telemetry, src/mcp/server.ts, src/ui/web/pages/usage.tsx
---

# Usage telemetry

sgx is a tool an agent uses, and until now nothing recorded *how*. This adds a local, per-repository
record of every tool call — which tool, with what arguments, how long it took, how much text came
back, whether the ledger kept anything out of the response, and what the agent did next.

Everything stays in `<root>/.sgx/graph.db`. Nothing is sent anywhere.

## What is recorded

One row per tool call, one row per session.

```sql
CREATE TABLE tool_sessions (
  id          TEXT PRIMARY KEY,   -- MCP session uuid, or `cli:<ppid>` / $SGX_SESSION
  surface     TEXT NOT NULL,      -- 'mcp' | 'cli'
  client      TEXT NOT NULL,      -- MCP clientInfo.name: claude-code, codex, cursor…
  client_ver  TEXT NOT NULL,
  started_ts  INTEGER NOT NULL,
  last_ts     INTEGER NOT NULL,
  calls       INTEGER NOT NULL,
  errors      INTEGER NOT NULL,
  out_bytes   INTEGER NOT NULL,
  saved_bytes INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE tool_calls (
  id          INTEGER PRIMARY KEY,
  session     TEXT NOT NULL,
  seq         INTEGER NOT NULL,   -- ordinal within the session: the trace order
  ts          INTEGER NOT NULL,   -- call start, epoch ms
  tool        TEXT NOT NULL,
  surface     TEXT NOT NULL,
  client      TEXT NOT NULL,      -- the agent that made THIS call (docs/usage-breakdown.md)
  args        TEXT NOT NULL,      -- JSON, truncated to ARGS_MAX
  ms          REAL NOT NULL,
  ok          INTEGER NOT NULL,     -- 0 only when outcome is 'error'
  outcome     TEXT NOT NULL,        -- 'ok' | 'finding' | 'recovered' | 'error'
  error       TEXT NOT NULL,        -- the reason, from the tool's message or the command's stderr
  out_bytes   INTEGER NOT NULL,
  out_tokens  INTEGER NOT NULL,   -- estimate, ~4 chars/token
  saved_bytes INTEGER NOT NULL,   -- what the session ledger kept out of this response
  epoch       INTEGER NOT NULL
);
```

`saved_bytes` is measured as the delta of the running `ledger_saved_bytes` counter across the call,
so `show` and `context` report their own dedup savings without either having to know about telemetry.

## Where the recording happens

The MCP tool handler in `createMcpServer` is the single chokepoint every agent call passes through:
argument decoding, the tool body, the epoch footer, errors. It is the only place that records MCP
calls. `main()` records CLI runs the same way, but only when `.sgx/graph.db` exists once the command has
finished: `sgx --version` in an unindexed directory must not be what creates a graph.

Rules the recorder holds to:

- **A telemetry failure never fails a tool call.** Every write is wrapped; a failure is dropped.
- **Nothing opens a second connection.** The recorder writes through the session's own `Graph`,
  so it never contends with the watcher's transactions.
- **A call made before the graph is open is held, not lost.** The first calls of a cold session
  arrive while the repository is still indexing. They queue in the recorder (`PENDING_MAX`, 64) and
  are written with their own timestamps as soon as a graph appears. If none ever does, they are
  dropped.
- **`SGX_USAGE=0` turns it off.** No rows are written and the screens read empty.
- **Retention is bounded**: `MAX_CALLS` (50,000) rows, pruned oldest-first every `PRUNE_EVERY`
  (500) writes. Sessions with no remaining calls go with them.

Arguments are kept because they are the interesting part — which questions the agent asks `where`,
which paths it outlines, which budgets it gives `context`. They are truncated to 240 characters and
stay on the machine that made the call.

## Outcomes: a finding is not a failure

`check` exits 1 because it found drift. `where` exits 1 because nothing matched. Neither is sgx
failing, and counting them as errors made the screens read 32% errors on a healthy repository.

Every call is recorded as one of four outcomes:

| Outcome | CLI | MCP |
| --- | --- | --- |
| `ok` | exit 0 | the tool answered |
| `finding` | exit 1 — ran fine, the answer is negative: drift found, nothing matched, no target resolved | — |
| `recovered` | — | the tool failed and auto mode answered anyway (`docs/routing.md`) |
| `error` | exit 2 or higher, or a thrown error: misuse, a missing precondition, a crash | `isError` |

Only `error` counts towards the error rate. Findings get their own column, because a repository
where `check` keeps finding drift is worth seeing and is not the same as one where `check` keeps
crashing.

`recovered` exists for the same reason, one level up. `improve`'s `failing` finding writes a line
into `.sgx/instructions.md` telling every future session that a tool keeps failing — so a call that
ended in an answer must never be counted as an error, or auto mode would teach agents to stop using
the tools it just repaired. The original failure is still stored in `error` on the recovered row,
which is what lets `improve` report *`show` was repaired 7×* without telling anyone to avoid it.

The reason is recorded with the outcome. MCP tools return their message directly; the CLI has only
an exit code, so `main()` captures what the command wrote to stderr and keeps its first line. That
is why the board no longer prints `4× check:` with nothing after the colon.

## What it answers

`src/telemetry/usage.ts` turns the rows into the numbers worth acting on:

| Reading | Why it matters |
| --- | --- |
| Calls per tool, error rate | Which tools the agent actually reaches for, and which ones it fails against |
| p50 / p95 latency | Where sgx is slow enough that an agent would rather grep |
| Output tokens per tool | What sgx costs the agent's context, per tool and in total |
| Ledger savings | What the session ledger kept out of responses — the dedup payoff |
| Share of tokens returned | Which tool is actually spending the agent's context: one tool at 50% is the thing to fix |
| Transitions (`from` → `to`) | The shapes of use: `where` then `show`, `context` then `impact` |
| Repeated arguments | The same question asked twice: a caching or instruction problem |
| Per-hour buckets | Bursts against idle time; which sessions were heavy |
| Calls per agent, repository, project | Which agent is actually using sgx, and where (docs/usage-breakdown.md) |

## Surfaces

- `sgx usage` — summary: totals, per-tool table (calls, errors, findings, latency, tokens and their
  share of the total), transitions, top arguments, recent sessions.
- `sgx usage --trace` — the call-by-call timeline, newest first, one line each.
- `sgx usage --sessions` — one line per session.
- `sgx usage --clear` — drop every recorded row.
- `sgx usage --by agent|tool|surface|session|repo|project` — the same numbers, grouped. `repo` and
  `project` merge across a scope: `--all`, `--project <p>`, `--workspace <w>`.
- Flags: `--since 24h|7d|30m`, `--session <id>`, `--tool <name>`, `--agent <name>`,
  `--surface mcp|cli`, `--limit`, `--json`.
- Web UI `/usage` — the same numbers with a calls-over-time chart, a latency-against-tokens scatter,
  the tool table, transitions and a live trace. Polls every 5s.

## Not in scope

Sampling and any remote export. Each repository still owns its rows: the cross-repository views
(`--by repo`, `--by project`, and every other dimension under a wide scope) federate the way
`sgx changes --all` does, merging per-repo answers rather than joining across SQLite files
(docs/usage-breakdown.md).
