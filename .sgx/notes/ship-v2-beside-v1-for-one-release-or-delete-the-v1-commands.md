---
kind: decision
title: v1 was deleted when v2 landed, not kept beside it for a release
status: accepted
anchors:
  - src/cli.ts
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

Asked as: ship v2 beside v1 for one release, or delete the v1 commands, tools and routes when v2 lands? Keeping v1 would have let the A/B harness compare them on the same tasks; deleting it halved the surface and the README. The goal for the redesign said ZERO BACKWARDS COMPATIBILITY IS NEEDED, so v1 went; it is in git at 997ca56, the last commit with both. Don't add v1 commands back as aliases; `sgx hook` is the one place that still accepts v1 arguments, so repositories v1 wired keep working.
