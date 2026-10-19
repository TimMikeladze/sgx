---
kind: gotcha
title: Handles change when a symbol is renamed or its file moves
status: proposed
anchors:
  - src/index/handles.ts#handleFor@1jmlwczl
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

A handle hashes `path`, `qualname`, `kind` and the overload index. It survives body edits only. Notes keyed by handle (v1 `notes`, ledger, edge judgements, recall links) are orphaned by a rename or a move, even though the indexer detects moves by body hash in `applyBatch`. v2 notes anchor by `path#qualname@bodyhash` for this reason.
