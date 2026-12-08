# Responsive find

`find` hung for minutes in a monorepo (sgx 0.2.0 report, 2026-12-08). The slow index pass is fixed
(CHANGELOG, Unreleased), but two things still let one slow step stall every tool call:

- `sgx mcp` and `sgx ui` run index passes on the JS thread. bun:sqlite is synchronous, so while a
  pass runs, no tool call, timer or stdin message is handled.
- `find` itself rebuilt its vector matrix from scratch after every epoch bump and scanned all of
  `search_docs` for coverage on every call.

## Index passes in a worker

`startIndexWorker(graph)` (src/index/worker-host.ts) starts one Bun Worker (src/index/worker.ts)
that opens its own connection to the same index. While it runs, `indexRepo(graph, …)` and
`linkCommits(graph)` on that graph post the job to the worker and await the result, so the watcher,
`review` and the first pass all leave the main thread free. In WAL mode the main thread reads the
last committed epoch, so `find` answers from the previous pass while the next one runs.

- One worker per server, jobs run in order. The index lock (`.sgx/index.lock`) still orders the
  worker against other processes; the worker and the main thread share a pid, which the lock treats
  as alive, so neither steals it from the other.
- `opts.pool` (a ParsePool) can't cross threads: a call that passes one runs inline.
- A worker that fails to start, or dies, is dropped and every later job runs inline, as before.
- Errors come back with their `code`, so `SGX_INDEX_BUSY` still reads as busy.
- The compiled binary lists the worker as an entrypoint, like the parse worker.

The CLI and the hook keep running passes inline: they are one-shot and nothing else waits on them.

## A seeded index answers at once

A new worktree's index starts as a copy of a sibling's (src/index/seed.ts). Tool calls used to wait
for its first full pass. Now they answer from the copy at once, and every MCP tool's answer ends with
one line (`CATCHING_UP` in src/v2/mcp.ts) saying the index is a sibling's copy still catching up.
`sgx ui` serves the copy too, with no such indicator on the page. A checkout with no index at all
(epoch 0) still waits: an empty index has nothing to answer from.

## Incremental vectors

The per-checkout matrix (src/search/vectors.ts) becomes a view that is patched, not rebuilt:

- `refreshSearch` bumps `search_rev` in `meta` with every change to the rows and stamps each file
  it rebuilt in `search_files.rev` (migration 22). The epoch is no use here: it commits in the pass's
  transaction, and the search rows in a second one, so a reader in between saw the new epoch with
  old rows. A content hash isn't enough either: a file edited and reverted gets new rows under its
  old hash.
- When `search_rev` moved, the view reads `search_files` (path, rev), drops the rows of every path
  that is gone or whose rev moved, then reads those paths' new rows from `search_docs`. Every drop
  comes before any add, since `search_docs` reuses rowids. More than 20% of files changed: one scan
  of `search_docs` instead. All of it reads inside one read transaction, so a pass the worker
  commits meanwhile is seen whole or not at all. Vectors are fetched from the store only for hashes
  the view has no vector for.
- Rows whose hash had no vector are re-checked when the store changes; with more than 5,000 of them
  (a checkout still being embedded by another process) at most once a minute. Vectors this process
  embeds go straight into the view.
- `vectorCoverage` reads the view's counts when one exists, so `find`'s per-call check no longer
  groups all of `search_docs`. Without a view (CLI), it checks the checkout's hashes against the
  store's index in chunks instead of loading every hash the store holds.
- `refreshVectors` takes what to embed, and the hashes to mark `seen`, from the view when the
  process keeps one, and fills the view with what it embedded.
- Vectors are kept as int8 with one float scale per row: 388 bytes a row instead of 1,536. Scores
  are `scale × Σ q·query`. Checked with scripts/find-eval.ts against float32.
- The top `limit` scores are kept with a heap instead of sorting every row.

A memory-mapped matrix file shared by all servers would save more memory, but each server would
have to notice another's writes and remap. int8 is local to one process and gets most of the saving.

## The main thread's writes

With a pass holding the write lock on the worker, a write from the main thread would block it for
the 5 s busy timeout, then fail. The server's only main-thread writes to `graph.db` were the vector
bookkeeping in `meta` (`vectors_model`, `vectors_seen`) and emptying a legacy `search_vectors`;
they go through `graphWrite` (src/index/remote.ts), which runs them on the worker. `refreshVectors`
doesn't await them: the worker runs jobs in order, so an awaited write would make `find`'s top-up
wait for the whole pass in front of it. Marking `seen` again, or copying legacy vectors again, is
harmless when a write hasn't landed yet. `linkCommits`
runs there too. Notes, sessions and reviews are files, not rows.

## Measured

On this machine (Apple silicon, bun 1.4.5), with synthetic indexes:

| | before | after |
|---|---|---|
| a 5 ms timer during a 3.8 s index pass (3M refs) | fired once, after the pass | fired 797 times, longest gap 6 ms |
| a `find` tool call asked 300 ms into a 3.9 s pass | answered after 3,597 ms | answered after 4 ms |
| `find`'s vector search, steady, 1M docs | 374 ms | 222 ms |
| the same right after a pass that changed one file | 2.9 to 3.0 s | 0.23 s |
| `find`'s two coverage checks | 0.85 s | 0 ms |
| first search (view built) | 7.1 s | 4.1 s |
| process RSS after those | 4.4 to 10.5 GB | 0.98 GB |
| `vectorCoverage` without a view (the `sgx find` CLI) | about 0.5 s | 0.79 s |

int8 against float32 on this repository (2,125 rows, real model, the 29 questions in
scripts/find-eval.ts): the top 10 overlap 0.99 on average (worst 0.9), the top 100 0.987 (worst
0.96), and 28 of 29 queries keep the same first hit.

A Bun Worker terminated inside a transaction rolls it back, and the main connection writes at once
afterwards, so stopping the server mid-pass leaves the index usable. The host also removes
`index.lock` when it names this pid and no thread here holds it.

## Not changed

- Embedding still runs on the main thread. onnxruntime does its work on its own threads and the
  embedding loop awaits between batches; the daily `seen` marking now runs in chunks of 10,000
  hashes that yield between them.
- Building the view the first time is one synchronous read of every vector: 4.1 s at 1M rows, in
  which the server answers nothing.
- An `sgx mcp` or `sgx ui` from before this change, still running on the same checkout, rewrites
  search rows without bumping `search_rev`. Its rows are spotted by `search_files.rev = 0`
  (migration 22 stamps existing rows 1): the view re-reads those paths on every search, the next
  pass here stamps them, and `meta.older_writer_at` records the sighting. While rev-0 rows exist,
  or for 30 minutes after the last sighting, every MCP answer and the first prompt hook of each
  session end with `RESTART_HINT` (src/v2/older.ts): reconnect sgx with `/mcp` in Claude Code
  sessions started before the upgrade, restart Codex sessions and `sgx ui`.
- Every number above is from synthetic indexes on one machine, not from the reporter's monorepo.
- Testing: `expect(promise).rejects` in bun:test doesn't run the event loop while it waits, so a
  promise settled by a worker message never settles inside it. worker.test.ts awaits with `.then`.
- Re-resolution cost for a rename whose name is used by many refs (CHANGELOG, Unreleased).
