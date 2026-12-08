# Vectors shared between worktrees

## Problem

On a monorepo checkout (about 20,000 files) the first index took over 7.5 minutes at about 370% CPU
and left a 2.3 GB database. Each linked worktree has its own index in its own git directory
(`.git/worktrees/<name>/sgx/graph.db`), so every new worktree an agent session starts in paid that
again, and the MCP server did it on its first start in any checkout without an index.

Measured on a 9,876-file clone (42,429 symbols, 13,071 search rows):

| step | time | size |
| --- | --- | --- |
| index (parse, resolve, git, search rows) | about 2 s | 42 MB |
| embeddings | 22 s of 24 s, 89 s of CPU | 58 MB |

`search_vectors` was a `WITHOUT ROWID` table, so every 1.5 KB vector spilled onto its own 4 KB
overflow page: 51 of the 58 MB were overflow pages.

## What changes

Vectors move out of the per-checkout index into one store per repository:
`sgx/vectors.db` in the git common directory (the main checkout's `.git/sgx/vectors.db`, which every
linked worktree resolves through its `commondir` file). Outside git it is `.sgx/vectors.db`.

A row is keyed by model and the hash of the text embedded (`search_docs.vtext_hash`, `Bun.hash` of
exactly that text), not by symbol handle. A text embedded in any checkout is never embedded again in
another, so a new worktree embeds only the symbols it changed. Two worktrees on the same commit
store one copy.

- The store is a rowid table, so a vector sits in its leaf page instead of an overflow page.
- It has its own SQLite connection, not `ATTACH`: `graph.tx` begins immediate, and an attached
  database would make one worktree's index pass block another's.
- One embedder at a time per repository: `sgx/vectors.lock` beside the store, the same pid lock as
  `index.lock`. A checkout that waited re-reads the store and embeds only what is still missing.
  `find`'s small top-up doesn't wait; it answers from what is stored.
- The vectors a process keeps for search (int8, one scale per row) are patched, not rebuilt: after a
  search pass, the rows of files whose `search_files.rev` moved are swapped, and the store is read
  only for hashes the view has no vector for. Rows still missing a vector are re-read when another
  process wrote to the store (`PRAGMA data_version`), at most once a minute when more than 5,000
  are missing (docs/v2/responsive-find.md).
- Prune: each row has `seen`, the day a checkout last used it, refreshed once a day per checkout.
  A row no checkout has used for 30 days is deleted, which covers removed worktrees and old models.
  Free pages are reused, so the file stays at its high-water mark.
- An index that has vectors in its own `search_vectors` table moves them into the store on its
  next refresh and empties the table, so the main checkout doesn't embed again. The emptied pages stay
  in `graph.db` until it is vacuumed.

## Measured

On the same clone, with the old index's vectors already in the store:

| | before | after |
| --- | --- | --- |
| first `sgx index` in a new worktree | 24 s, 89 s of CPU | 2.3 s, nothing embedded |
| worktree `graph.db` | 105 MB | 44 MB |
| vectors | 58 MB in each index | 28 MB once, in `vectors.db` |
| `sgx find` (refresh, then search) | 780 ms | 520 ms |
| prompt hook | 425 ms | 289 ms |

Moving an old index's 13,071 vectors into the store took under a second. The store's WAL is
truncated after a refresh that wrote, and the move goes in batches of 2,000, so the WAL never holds
the whole store.

## What stays per worktree

The rest of the index: 2.3 s and 44 MB on the clone above. No copy of a sibling's `graph.db` is
made. That ratio may not hold on the monorepo: 13,071 rows took 22 s to embed here, so 7.5 minutes is
in the order of 270,000 rows, about 1 GB of the 2.3 GB, which leaves about 1 GB of index per worktree.
This query on its `graph.db` says where the bytes are:

```sh
sqlite3 "$(git rev-parse --git-dir)/sgx/graph.db" \
  "SELECT name, round(sum(pgsize)/1048576.0) AS mb FROM dbstat GROUP BY name ORDER BY mb DESC LIMIT 12"
```

## Seeding a new worktree's index

A checkout with no `graph.db` starts from a copy of a sibling's instead of parsing every file. On
the clone above (vectors off, to time the index alone): cold 2.2 s; `VACUUM INTO` 0.18 s plus an
index pass of 0.52 s that re-hashes every file (checkout gives them new mtimes) and parses none.

- Source: the main checkout's index or any linked worktree's, under the common git directory, the
  one written most recently. It must have an epoch above 0, no migration this sgx doesn't know, and
  the same extractor version; otherwise the checkout indexes from scratch as before.
- Copy: `VACUUM INTO` a temp file beside the target, a consistent snapshot even while another
  process writes the source. Per-checkout rows are deleted from the copy: the hook ledger, tool
  telemetry, the change feed and index history, v1 notes, `search_vectors`, and `branches` (its
  `is_head` is the sibling's), so the first pass re-reads refs. Git history and the commits linked
  to symbols (`recall_*`) stay: it is the same repository, and a different HEAD re-mines on the
  first pass. `recall_docs` must not be emptied alone: `recall_fts` keeps its rowids.
- A source from before the shared store still holds its vectors in `search_vectors`. They are
  copied into the store before the snapshot, and the source is left as it is, so the copy embeds none.
- The copy carries `seed_pending` until its first full pass. The MCP server and the UI run that pass
  on their index worker and answer from the copy meanwhile; each MCP answer ends with a line saying
  the index is a sibling's copy still catching up (docs/v2/responsive-find.md). A copy has the
  sibling's epoch, so "epoch 0" no longer says "never indexed". Passes before it write no change-feed rows: what differs from the sibling is not
  a change made here. Measured on a worktree 15 commits behind its source (1,536 files differ): `find`
  for a symbol only that worktree has answered at 1.8 s, at its own lines.
- Placing it: `link` the temp file to `graph.db`, which fails if another process got there first,
  so a file another process already opened is never replaced.
- Who seeds: `sgx mcp`, `sgx ui` and every command that refreshes the index. Not the hook itself:
  in a checkout with no `graph.db` it reads an empty index in memory (and doesn't load the model)
  and starts `sgx index` in the background with vectors off, at most once a minute, only when a
  sibling can seed it. With no sibling it starts nothing, so a hook never builds an index from
  scratch. Measured: the first hook returned in 172 ms; the next, 1.5 s later, had the code context.
  The hook's seen-ledger lives in `graph.db`, so a note can repeat until the index exists.
- The MCP server answers `initialize` before its first index pass; a tool call waits for that pass.
  A fresh clone with no sibling still builds from scratch, but the client no longer times out on it.

## Checks

- A linked worktree of an indexed checkout embeds 0 texts after its first index pass.
- Two checkouts refreshing at once embed each distinct text once.
- A checkout's search sees vectors another process stored, without an index pass of its own.
- Rows unused for 30 days go; rows in use stay.
- Vectors in an older index's `search_vectors` are moved, not re-embedded.
