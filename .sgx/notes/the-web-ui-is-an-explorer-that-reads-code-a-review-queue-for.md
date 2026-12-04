---
kind: decision
title: The web UI is an explorer that reads code, a review queue for notes, and an Ask page, in a dense Vercel-style look
status: proposed
anchors:
  - src/v2/web/explore.tsx#ExplorePage@90nmzmpd
  - src/v2/web/memory.tsx#MemoryPage@1lvteb5a
  - src/v2/web/app.css
by: claude aa010d1e 2026-11-18
created: 2026-11-18
supersedes: the-web-ui-is-one-explorer-that-reads-code-with-memory-agents
---

Decided 2026-11-17 (docs/v2/ui.md). Explore shows one thing at a time with its neighbours on the right, and notes are drawn in the source above the code they are anchored to. Memory opens on a review queue (questions, stale notes, proposed notes) decided from the keyboard, and All notes groups the library by area. Asking has its own page, #/ask?q=, beside the text an agent gets for the same question. The look follows Vercel's dashboard at the owner's request: Geist and Geist Mono bundled in web/fonts (the UI loads nothing from the network), greys for the chrome, hue only for the kind of thing (blue code, amber notes, green agent work). Don't add a screen per noun: add a view to the thing it belongs to.
