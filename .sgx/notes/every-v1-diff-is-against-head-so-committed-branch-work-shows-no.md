---
kind: gotcha
title: Every v1 diff is against HEAD, so committed branch work shows no change
status: proposed
anchors:
  - src/analysis/diff.ts#workingChanges@muv8nmeq
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

`workingChanges` runs `git diff HEAD`. Once an agent commits on a feature branch, `impact --diff`, `check`, `tests` and `verify-edit` see nothing. v2 `review` diffs against the merge-base with the default branch.
