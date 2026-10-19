---
kind: decision
title: Ship v2 beside v1 for one release, or delete the v1 commands, tools and routes when v2 lands?
status: accepted
anchors:
  - src/cli.ts
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

v2 runs as `sgx v2 …` today. Keeping v1 for a release lets the A/B harness compare them on the same tasks; deleting it at once halves the surface and the README. The design (docs/v2/design.md) assumes deletion after the memory benchmark.

Decision: Delete v1 when v2 lands. The person's goal for the redesign said: ZERO BACKWARDS COMPATIBILITY IS NEEDED. (claude df3fe11b 2026-10-19)
