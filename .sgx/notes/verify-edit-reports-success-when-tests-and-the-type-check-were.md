---
kind: gotcha
title: verify-edit reports success when tests and the type-check were skipped
status: proposed
anchors:
  - src/analysis/verify.ts#verifyEdit@38qoz071
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

The verdict is `steps.every((s) => s.status !== "failed")`, so check:ok + types:skipped + tests:skipped prints "verified" (asserted in `verify.test.ts`). A change that no test reaches is a skip, not a failure. Report the three states separately; never read "verified" as "tested".
