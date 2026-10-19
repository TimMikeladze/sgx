---
kind: gotcha
title: A mistyped flag is silently ignored by v1 commands
status: proposed
anchors:
  - src/index/cli.ts#parseFlags@df7gn3pb
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

`parseFlags` turns any unknown `--x` into a boolean, so `--limt 5` runs with the default limit and no error. v2 commands reject unknown flags.
