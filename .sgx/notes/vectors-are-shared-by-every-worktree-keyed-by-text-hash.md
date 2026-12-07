---
kind: decision
title: Vectors are shared by every worktree, keyed by text hash
status: proposed
anchors:
  - src/search/vectors.ts#refreshVectors@nl96fkl2
  - src/db/graph.ts#sharedDir@67q1jhhj
by: claude 0900eddf 2026-12-07
created: 2026-12-07
---

Embedding was 22 of 24 s and 58% of the bytes of a cold index, and each linked worktree paid it again (7.5+ min and 2.3 GB on a 20,000-file monorepo). The store is .git/sgx/vectors.db in the common git directory, keyed by model and vtext_hash, on its own connection: ATTACH would let graph.tx (BEGIN IMMEDIATE) in one worktree block another. sharedDir resolves to a real path because git writes a worktree gitdir resolved, and two spellings would split the pid lock in one process. See docs/v2/shared-vectors.md.
