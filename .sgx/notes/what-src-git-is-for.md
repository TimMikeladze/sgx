---
kind: concept
title: What src/git is for
status: proposed
anchors:
  - src/git/
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

Git without a library: `git.ts` runs git with an argument array, `mine.ts` reads up to 2,000 commits into commits, per-file line counts, owners and co-change pairs, `refs.ts` reads branches and remotes, and `query.ts` reads the mined tables back.
