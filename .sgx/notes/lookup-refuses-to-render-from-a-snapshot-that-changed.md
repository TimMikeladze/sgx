---
kind: rule
title: Lookup refuses to render from a snapshot that changed
status: proposed
anchors:
  - src/lookup/materialize.ts#lookupMaterialize@3owbru0p
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

A candidate carries the root, generation, epoch and sgx version it was built from; `lookupMaterialize` answers `stale / snapshot-changed` when any differs. Don't relax this to a warning: the offsets it renders from would point into a different file.
