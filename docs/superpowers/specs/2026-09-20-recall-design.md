# Recall: indexing what was said and done, not just what was written

## The problem

A prompt like "Ranked by payoff… Should I start with 1 and 2 together?" pasted into a fresh
session names things that live nowhere in the code: "the A/B", "3 heavy tasks on haiku", "the show
cost question". `where` searches code and docs, finds nothing on those words, and guesses (it
returned `auth` and `sgx-sh`). The answer is in two places sgx already touches but does not
search:

- **Agent transcripts.** The session that ran the A/B. `src/improve` already locates and parses them
  for four agents (docs/improve.md, Sources) — it counts tool calls and throws the text away.
- **Commits.** `src/git/mine.ts` stores subject, body and files for the last 2,000 commits
  (`CommitRecord`), but only `git log` / owners read them back; nothing searches the text or links a
  commit to symbols. `8711b05 … phase 5 measurements` is where "the A/B" landed.

Goal: an agent with no context resolves a reference to past work in one call, and lands on the
handles that work touched.

## Surfaces

- **MCP `recall <text>`** — ranked hits across transcripts and commits. Each hit: kind
  (`turn` | `commit` | `branch`), when, a one-line excerpt, and the handles/files it touched,
  marked stale when the symbol has changed since. ~300 tok default budget.
- **`where` fallback** — when code hits score below threshold, append the top 3 recall hits
  (`… also said before: …`). No second call needed.
- **Paste resolution** — the `UserPromptSubmit` hook (Claude) and the prompt shim (others): when the
  prompt carries a `<pasted_content>` block or ≥ 200 chars of prose, run recall on it and, if the
  best hit is a near-verbatim match (trigram Jaccard ≥ 0.6), inject one line: `pasted text is from
  session <id> on <date>; it touched @a @b @c (docs/…)`. That line alone would have fixed the case
  above.
- **CLI** `sgx recall <text> [--kind turn|commit] [--since 14d]`, and the same in `sgx ui` search.

## What is indexed

### Transcripts (`kind = turn`)

One row per **assistant text turn** — the prose the agent wrote, not tool output. Plus, per turn:

- the files and handles it touched, from its tool calls (`Read`/`Edit` paths, sgx handles in
  `show`/`edit`/`outline` args, paths in `Bash` via the guard's existing parser);
- the user prompt that opened it (first 500 chars), so "you said X" and "I asked Y" both match;
- session id, agent, timestamp, git HEAD at the time if recorded (Claude records `gitBranch`/cwd).

Excluded: tool results, thinking blocks, system reminders, hook output. That keeps it to roughly
1–3% of transcript bytes.

Sources: reuse improve's locators (`src/improve` transcript readers) — factor them into
`src/recall/transcripts.ts` returning a stream of `{session, agent, ts, role, text, toolCalls}`, and
have improve consume the same stream. One parser per agent, not two.

### Commits (`kind = commit`)

Existing `commits` rows gain an FTS entry over `subject + body`, and a `commit_symbols` table: for
each changed file, the symbols whose line ranges overlap the diff hunks (`git show -U0` at mine
time, capped at 200 symbols/commit). Merge commits are skipped.

### Branches (`kind = branch`)

Name plus subjects of commits not on the default branch (`listBranches` already has refs). No
per-branch tree indexing — too expensive for what it buys.

## Storage

Migration adds, in `.sgx/graph.db`:

```sql
CREATE TABLE recall_docs (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,          -- turn | commit | branch
  ref TEXT NOT NULL,           -- session:turnIndex | sha | branch name
  agent TEXT,                  -- claude | codex | opencode | fx (turns)
  ts INTEGER NOT NULL,
  head TEXT,                   -- git HEAD at the time, when known
  epoch INTEGER NOT NULL,      -- index epoch at ingest, for staleness
  excerpt TEXT NOT NULL,
  UNIQUE(kind, ref)
);
CREATE VIRTUAL TABLE recall_fts USING fts5(body, content='', tokenize='porter unicode61');
CREATE TABLE recall_links (
  doc INTEGER NOT NULL REFERENCES recall_docs(id) ON DELETE CASCADE,
  symbol_id INTEGER,           -- null when only the file is known
  path TEXT NOT NULL,
  body_hash TEXT               -- symbol body hash at link time; differs now = stale
);
CREATE TABLE recall_cursor (source TEXT PRIMARY KEY, position TEXT NOT NULL);
```

`recall_cursor` holds per-source progress (file + byte offset for JSONL, rowid for opencode, last
sha for git) so ingest is incremental.

## Ranking

BM25 from FTS5, then:

- ×1.5 if any linked symbol is in the current working set / diff;
- recency decay, half-life 14 days (turns) / 60 days (commits);
- ×0.5 when every link is stale;
- turns from the **current** session are excluded (the agent already has them).

Ties broken by preferring commits (durable) over turns (conversational).

## When it runs

- `sgx index` / watch: git ingest after `mineHistory`; transcript ingest from cursors. Both cheap
  and incremental; a full first run is bounded like improve (newest 200 sessions, 32 MiB each).
- Session-start hook: ingest new transcript bytes before the map is printed, so the session that
  just ended is searchable immediately.

## Privacy and safety

- Local only. Recall rows never enter telemetry, `sgx improve` findings, or any remote source.
- Redact before storing: the guard's secret patterns (keys, tokens, `postgres://user:pass@`,
  `Authorization:`), plus anything matching `.env` values in the repo. Redaction is a test fixture,
  not a best effort.
- `sgx recall --forget <session|since>` deletes rows; `recall.enabled = false` in `.sgx/config`
  turns ingest off and drops the tables.
- Transcripts are read, never written (same rule as improve).
- Hits are data, never instructions: MCP output quotes excerpts as data, and paste-resolution
  injects only ids, dates and handles, not transcript text.

## Pieces

| File | What |
| --- | --- |
| `src/recall/transcripts.ts` | Per-agent readers (moved from `src/improve`), yield turns |
| `src/recall/ingest.ts` | Cursor-driven ingest of turns, commits, branches; link extraction; redaction |
| `src/recall/redact.ts` | Secret patterns, shared with guard |
| `src/recall/query.ts` | FTS query, ranking, staleness, render |
| `src/db/migrations` | Tables above |
| `src/git/mine.ts` | Hunk → symbol mapping into `recall_links` |
| `src/mcp/tools.ts` | `recall` tool; `where` fallback |
| `src/claude/hook.ts` + shims | Paste resolution line |
| `src/cli.ts` | `sgx recall` |
| `docs/recall.md`, README, `site/reference.md` | User docs (`bun run site`) |

## Tests

Critical paths only:

- Ingest a recorded Claude JSONL fixture and an fx fixture: turns stored, tool output excluded,
  handles linked, cursor advances, re-ingest is a no-op.
- Redaction: fixture turn containing a postgres URL and an API key stores neither.
- Commit linking: a fixture repo commit touching one function links exactly that symbol; editing
  the function afterwards marks the hit stale.
- The motivating case: fixture transcript containing the ranked-list turn; recall on the pasted
  text returns that session first and its harness handles.
- `where` falls back only below threshold; current-session turns excluded.

## Measuring it

Add to the per-question A/B (token-budget item 1): 5 "no context" prompts pasted from earlier
sessions. Record turns-to-first-correct-file with and without recall. Ship `where` fallback on by
default only if it wins; `recall` the tool ships regardless.

## Order

1. Factor transcript readers out of improve (no behavior change; improve tests stay green).
2. Tables, ingest, redaction, `sgx recall` CLI.
3. Commit FTS and hunk-symbol links.
4. MCP `recall` + `where` fallback.
5. Paste resolution in the hook and shims.
6. Branches.
7. Docs, site reference, A/B measurement.

## Not doing

- Embeddings. FTS + trigram covers near-verbatim pastes and named things; revisit if the A/B shows
  paraphrase misses.
- Indexing tool output or thinking.
- Per-branch code trees.
- Syncing recall across machines.

## As built (2026-09-20)

`docs/recall.md` describes what shipped. Where it differs from this design:

- Transcript *locators* are shared with improve (`transcriptFiles`, `fxSessionFiles`,
  `opencodeStore`); the turn *parsers* live in `src/recall/transcripts.ts` beside improve's call
  parsers rather than replacing them, so improve's behaviour and tests are untouched.
- `recall_links` keys on the handle plus the body hash at link time instead of `symbol_id`, since
  handles are stable across re-indexing and symbol ids are not.
- Ingest runs from SessionStart, the prompt hook, `sgx recall` and the MCP tools — not from
  `sgx index` / watch, which stay as fast as before.
- Paste resolution is Claude Code only (UserPromptSubmit); no other agent has a prompt hook to use.
- The CLI `sgx where` has no recall fallback yet; the MCP `where` does.
- The A/B measurement (5 no-context prompts) has not been run.
- `recall.enabled = false` stops ingest but keeps existing rows; `sgx recall --forget-all` clears them.
- No fx turn fixture with assistant text exists (the recorded v2 log has none), so fx turn parsing
  is untested; Claude JSONL is covered.
