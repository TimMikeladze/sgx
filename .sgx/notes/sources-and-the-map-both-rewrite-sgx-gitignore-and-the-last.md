---
kind: gotcha
title: Sources and the map both rewrite .sgx/.gitignore and the last writer wins
status: proposed
anchors:
  - src/sources/store.ts#writeManifest@2jlcrnhp
  - src/map/policy.ts#allowMapInGitignore@3vm8ondt
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

`writeManifest` overwrites `.sgx/.gitignore` and drops the `!map.json` exception; `allowMapInGitignore` only writes when the file is empty or `*`. Whichever runs second decides which committed file is silently ignored. v2 adds `!notes/` the same way, so the fix belongs in one shared writer.
