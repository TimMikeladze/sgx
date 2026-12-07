---
kind: gotcha
title: "A seeded index keeps recall_docs: recall_fts holds its rowids"
status: proposed
anchors:
  - src/index/seed.ts#seedIndex@4zjd8jpm
by: claude 0900eddf 2026-12-07
created: 2026-12-07
---

Emptying recall_docs in the copy left recall_fts full, so the next linkCommits inserted a new recall_docs id that already existed in recall_fts and failed with SQLITE_CONSTRAINT_PRIMARYKEY. Clear a table with an FTS companion only together with it. seed.test.ts commits in the worktree after seeding to catch this.
