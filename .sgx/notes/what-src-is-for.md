---
kind: concept
title: What src is for
status: proposed
anchors:
  - src/cli.ts
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

The entry point. `src/cli.ts` handles `--version`, `--help` and `--root`, then hands every command to `src/v2/cli.ts`; `root.ts` finds the repository root, the nearest directory with `.git`.
