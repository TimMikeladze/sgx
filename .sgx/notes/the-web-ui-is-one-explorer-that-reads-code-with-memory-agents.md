---
kind: decision
title: The web UI is one explorer that reads code, with Memory, Agents and Review beside it
status: proposed
anchors:
  - src/v2/web/explore.tsx#ExplorePage@23sg3f1i
  - src/v2/web/app.css
by: claude 8690de33 2026-11-14
created: 2026-11-14
---

Decided 2026-11-13 (docs/v2/ui.md). The six screens before it (Now, Atlas, Graph, Sessions, Review, Notes) could not show source and showed nothing of what agents receive. Explore shows one thing at a time (project, area, file, symbol, commit, person) with its neighbours on the right; notes are drawn in the source above the code they are anchored to. Hue means the kind of thing (blue code, amber notes, green agent work, grey history); the chrome has no accent colour. Notes, purposes and commit messages are set in a serif, code in the monospace. System fonts and no highlighter dependency, because the bundle is built at startup and the UI loads nothing from the network. Don't add a screen per noun again: add a view to the thing it belongs to.
