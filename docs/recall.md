---
title: Recall
description: How sgx indexes what agents said and what was committed, so a prompt about earlier work resolves to the code it touched
owner: T16
status: active
covers: src/recall, src/claude/hook.ts, src/mcp/tools.ts
---

# Recall

Design: `docs/superpowers/specs/2026-09-20-recall-design.md`. This page is what was built.

## Sources

| Kind | From | Indexed text | Links |
| --- | --- | --- | --- |
| `turn` | Claude Code, Codex JSONL; opencode's SQLite store; fx v2 `events.jsonl` (located by `src/improve/transcripts.ts`) | The opening prompt (500 chars, harness reminders stripped) and the agent's text (4,000 chars) | Paths and handles named in the turn's tool calls; `node_modules`, `.sgx`, `.git`, `dist` dropped |
| `commit` | `commits` / `commit_files`, mined by `sgx index` | Subject, body, changed paths | Every changed file, plus the innermost symbols overlapping each hunk (`git show -U0`, newest 200 commits per run) |
| `branch` | Local heads other than the default branch | Name, subjects of up to 50 commits ahead, changed paths | Paths changed against the default branch |

Tool output, thinking and sidechains are never read into the index.

## Tables (migration 16)

`recall_docs` (one row per turn, commit or branch), `recall_fts` (FTS5, Porter stemming, rowid =
doc id), `recall_links` (path, handle and the symbol's body hash at link time) and `recall_cursor`
(per-source progress: `size:mtime` for a transcript file, the store's mtime for opencode, the head
sha for a branch; `forgot:<session>` marks a forgotten session).

## When it ingests

- SessionStart hook, after `indexRepo`: all three sources.
- UserPromptSubmit hook, when the prompt has a paste: transcripts only.
- `sgx recall`, and the MCP `recall` / `where` tools (at most once per 30 s per server).

A transcript is re-read only when its size or mtime changed, and its session's rows are replaced
whole. A first run reads the newest 200 sessions per agent, 32 MiB each.

## Ranking

BM25 over the words of the query (stop words dropped, OR-ed so a pasted paragraph need not match
every word), then: × 1.1 commits, × 1.05 branches; recency half-life 14 days for turns, 60 for
commits, 30 for branches; × 1.5 when a hit touched a `focus` path; × 0.5 when every linked symbol
has changed since. A query of 120+ characters is also compared by trigram containment, and a
match of 0.6 or more is treated as a paste and ranked first regardless of age.

The caller's own session is excluded: by `session_id` in the hook, and in the CLI and MCP server
by the most recently written session when it was written in the last ten minutes.

## Surfaces

- `sgx recall <text> [--kind turn|commit|branch] [--since 14d] [--limit n] [--json]`
- `sgx recall --forget <session> | --forget-since 1d | --forget-all`
- MCP `recall` (`query`, `kind?`, `limit=5`, `since?` a duration like `14d`).
- MCP `where`: when no concept matches, up to three recall hits are appended.
- `sgx hook prompt` (installed by `sgx init` as `UserPromptSubmit`): for a `<pasted_content>` block,
  or a prompt of 200+ characters, one line naming the matching session and what it touched. When
  the matching turn made no tool calls, the session's most-touched paths and handles stand in.

## Privacy

Local only: recall rows are never read by telemetry, `sgx improve` or any remote source. Before a
row is written, `src/recall/redact.ts` replaces URL credentials, bearer/basic tokens,
`key=value`-style secrets, known key shapes (Anthropic/OpenAI, GitHub, AWS, Slack, Stripe, JWT,
PEM) and every value in the repository's `.env*` files. The hook injects ids, dates and handles,
never transcript text. `"recall": {"enabled": false}` in `.sgx/config.json` stops ingest.

## Not built yet

- A paste check for Codex, opencode and fx: they have no prompt hook sgx installs today.
- The CLI `sgx where` does not fall back to recall; the MCP tool does.
- Commit hunks are mapped onto today's symbol ranges, not the ranges at that commit, so an old
  commit in a file that has since moved can link a neighbouring symbol.
- Embeddings, tool output and per-branch code trees: `docs/superpowers/plans/2026-09-20-recall-next.md`.
