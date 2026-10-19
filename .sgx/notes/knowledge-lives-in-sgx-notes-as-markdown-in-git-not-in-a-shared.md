---
kind: decision
title: Knowledge lives in .sgx/notes as Markdown in git, not in a shared service
status: proposed
anchors:
  - src/v2/notes.ts
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

Context: v1 kept notes in graph.db (deleted by eject, never shared) and the map in one JSON file (ids collide on merge). The earlier redesign proposed a PostgreSQL service with membership and roles. Decision: one Markdown file per note, committed. Git gives sharing, review (the PR), history, ownership (CODEOWNERS) and permissions. Consequence: no live view of teammates' agents without an optional relay, which is the only server v2 would need.
