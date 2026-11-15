---
kind: gotcha
title: The web bundle is built once when sgx ui starts, so a change under src/v2/web shows only after a restart and a reload
status: proposed
anchors:
  - src/v2/web-routes.ts#uiRoutes@1s7o5ppe
by: claude 8690de33 2026-11-14
created: 2026-11-14
---

`uiRoutes` runs Bun.build at server start and serves the result with immutable caching. Editing a file under `src/v2/web/` changes nothing in a running server. Restart `sgx ui`, then reload the page; moving between `#/` routes does not reload the bundle, so a screenshot taken after only a hash change still shows the old code.
