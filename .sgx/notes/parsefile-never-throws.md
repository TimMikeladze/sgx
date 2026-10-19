---
kind: rule
title: parseFile never throws
status: proposed
anchors:
  - src/parse/parse.ts#parseFile@3tx0d5jx
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

A file comes back ok, partial or skipped (binary, too large, timeout); the indexer relies on this to keep one bad file from failing a whole epoch. Keep new extractors inside that contract: catch, record the status, return what was parsed.
