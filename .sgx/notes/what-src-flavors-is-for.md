---
kind: concept
title: What src/flavors is for
status: proposed
anchors:
  - src/flavors/
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

Framework conventions the parser can't see. It detects which frameworks each package uses (React, Next.js, Vite, Svelte, FastAPI, GraphQL, HTMX) from dependencies, config files and imports, and links what they imply, such as an HTMX `hx-get` to the route handler that serves it.
