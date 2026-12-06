# Handoff: make sgx speed up Claude Code and Codex

Paste everything below the line into a new Claude Code session opened in this repository.

---

You're working on sgx (this repo). Goal: an agent with sgx wired in finishes everyday code tasks in
fewer turns, fewer input tokens and less wall time than the same agent without sgx, at the same or
better pass rate. Today it doesn't. Build what's missing, then prove it with the benchmark.

## Where things stand (measured 2026-12-05)

Read docs/v2/agents.md and docs/v2/agent-benchmark.md first. Summary:

- `scripts/memory-ab.ts` runs Claude Code (`sonnet`) and Codex (`gpt-6.2-sol`, effort `medium`)
  with and without sgx. `--suite memory`: tasks whose answer is in a note. `--suite daily`: callers,
  commit lookup, bug fix, rename on this repo at `85476c7`, notes removed.
- Notes work: with sgx both agents follow a recorded decision 3 of 3; plain Codex ignored it 3 of 3.
- With no notes sgx adds nothing: both arms 12 of 12. sgx costs +23% input tokens on Claude (same
  dollars, cached) and +9% on Codex, and was 6-8% slower in wall time.
- Why:
  - Agents rarely call sgx. Claude made 1 sgx call in 12 daily runs; it used `rg`/`cat`. Codex used
    `graph`/`brief`/`review` on the rename and still took more steps.
  - Time is model turns (3-8 s each) and test runs, not search. sgx only helps if it removes turns.
  - `sgx ask` is keyword search (SQLite FTS5 + bm25 in `src/v2/ask.ts`, `src/index/search.ts`). There
    are no embeddings, so a question worded differently from the code matches no better than grep.
  - The MCP server exposes only `ask`, `graph`, `brief`, `review`, `note`. There is no tool that
    answers "where is the code that does X" with the exact symbol and its source in one call.
  - The daily tasks named the symbol outright, which is grep's best case.

The benchmark changes above may still be uncommitted in the working tree; build on them, don't
revert them.

## What to build

1. **Concept tasks in the benchmark, before any feature work.** Add 3-4 tasks to `--suite daily` where
   the prompt describes behaviour in words the code doesn't use, with checks pinned to `85476c7`.
   Examples: "where does sgx decide an agent has already seen a note?" (`ShownLedger` in
   `src/v2/brief.ts`); "what stops two sgx commands from indexing the same checkout at once?"
   (`src/index/lock.ts`); one edit task that needs the concept found first. Also add one task on a
   larger repo than this one (pick a public, permissively licensed repo, clone at a pinned sha, keep
   it out of git). Run plain vs sgx, repeat 3, both agents. Record turns, tokens, wall time. This is
   the baseline every change below is measured against.

2. **Semantic search.** Hybrid retrieval over symbols, files, notes and commit messages: keep bm25,
   add local embeddings, merge the two rankings (reciprocal rank fusion is fine). Constraints:
   runs offline, under Bun, no service and no API key; vectors live in `.sgx/graph.db` and update
   incrementally with the index (unchanged files stay a stat). Brute-force cosine over float32 blobs
   is fine up to ~100k symbols; measure before adding an ANN index. Check that the embedding runtime
   you pick (e.g. transformers.js with a small ONNX model such as bge-small or all-MiniLM) actually
   runs under Bun 1.4 and how big the download is; say where the model is cached. If none works
   acceptably, stop and tell me the options; don't ship a remote API by default.

3. **A one-call lookup tool.** New MCP tool (name it for what it does, e.g. `find`) that takes a
   question or a name and returns the top few symbols with path:line, signature, a short body excerpt,
   callers count and notes, sized to answer without a follow-up `Read`. The test of this tool is
   whether it removes turns; tune the result size against the benchmark, not by taste.

4. **Get the agents to use it.** The agents ignore tools they don't need to call. Work on:
   - tool descriptions that say when to call them instead of grep;
   - the `SessionStart` brief (one line on what sgx can answer, only if measured to help);
   - a `PreToolUse` hook on `Grep` and on `Bash` `rg`/`grep` that adds the sgx answer for the
     same query as context. Hooks **never deny, rewrite or delay** a tool call (see the note in
     `.sgx/notes/hooks-never-deny-rewrite-or-delay-an-agents-tool-call.md`); adding context is allowed.
     Keep the added text short and once per query; measure its token cost.
   - Codex reads through the shell and prints no hook output in `--json`; check what its
     `PreToolUse` on `Bash` delivers (sgx's `.sgx/v2` ledger is how the benchmark tells).

5. **Cut the overhead sgx adds when it has nothing to say.** The +23% tokens is the MCP tool list and
   brief on every turn. Shrink tool schemas and descriptions; make the session brief empty when there
   is nothing worth saying.

## Done means

- On the concept tasks, sgx arms beat plain on mean turns and input tokens, and are not slower in
  wall time, at equal or better pass rate, on both agents (repeat 3; say plainly where n=3 is too
  small to call it).
- On the existing daily tasks, sgx costs no more than ~5% extra tokens and isn't slower.
- The memory suite still passes 3 of 3 with sgx on both agents.
- `bun run typecheck` and `bun test` pass; new code has tests for the critical paths (ranking merge,
  incremental embedding update, the hook's added context).
- README, docs/v2/agents.md (new results tables, honest about what didn't improve), CHANGELOG, and
  `bun run site` regenerated. If a sgx MCP tool or command changes, update docs/json.md if its JSON
  output changes.

## Rules

- Write a short spec in docs/v2/ before building (approach per item above, decisions, what you
  measured to pick the embedding model).
- Use the sgx MCP tools (ask, graph, brief, review) to read this repo; run `review` before saying done.
- Bun only. No CI release workflows; I publish by hand.
- Benchmark runs spend money: Claude dollars and Codex tokens. Report the total. Codex runs use the
  isolated `CODEX_HOME` the harness sets up; don't touch `~/.codex/config.toml`.
- Don't commit until I ask; don't push.
