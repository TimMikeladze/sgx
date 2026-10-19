---
kind: concept
title: What scripts is for
status: proposed
anchors:
  - scripts/
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

Developer tooling that never ships in the binary: the build (`build.ts`, with `build-plugins.ts` re-signing the binary on macOS), the memory benchmark (`memory-ab.ts`, results in docs/v2/benchmarks), the GitHub fixture recorder, and the landing-page generator (`build-site.ts` and `site-content.ts`).
