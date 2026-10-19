---
kind: concept
title: What src/watch is for
status: proposed
anchors:
  - src/watch/
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

Keeps the index current while the UI or the MCP server runs: a recursive `fs.watch` filtered by the file-set rules, debounced into one incremental pass per batch, plus a HEAD check every 2 seconds that re-mines git after a commit. `feed.ts` records which symbols each pass changed.
