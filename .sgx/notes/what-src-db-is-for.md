---
kind: concept
title: What src/db is for
status: proposed
anchors:
  - src/db/
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

The SQLite index in `.sgx/graph.db`: the schema and its migrations, WAL mode with a 5 second busy timeout, and `openGraph`, which every command, the UI and the MCP server use. The epoch counter goes up once per index pass that changed something.
