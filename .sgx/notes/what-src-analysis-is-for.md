---
kind: concept
title: What src/analysis is for
status: proposed
anchors:
  - src/analysis/
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

What a change touches: `diff.ts` turns a git diff into changed symbols, `impact.ts` walks callers, importers, tests and co-change outward from them, and `documents.ts` links prose to the code its `covers:` front matter, links and fenced paths name.
