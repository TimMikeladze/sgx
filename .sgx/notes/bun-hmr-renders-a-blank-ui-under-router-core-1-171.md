---
kind: gotcha
title: Bun HMR renders a blank UI under router-core 1.171
status: proposed
anchors:
  - src/ui/server.ts#startUiServer@p7zsj0z8
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

Bun 1.4's HMR bundle of `@tanstack/router-core` throws on load ("reading replaceRouteChunk") and leaves every screen blank, so HMR is opt-in with `SGX_HMR=1`. `bun run dev` turns it on; if the page is blank there, this is why.
