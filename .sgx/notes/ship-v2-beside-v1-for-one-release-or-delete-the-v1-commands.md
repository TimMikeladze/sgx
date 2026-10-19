---
kind: question
title: Ship v2 beside v1 for one release, or delete the v1 commands, tools and routes when v2 lands?
status: proposed
anchors:
  - src/cli.ts
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

v2 runs as `sgx v2 …` today. Keeping v1 for a release lets the A/B harness compare them on the same tasks; deleting it at once halves the surface and the README. The design (docs/v2/design.md) assumes deletion after the memory benchmark.
