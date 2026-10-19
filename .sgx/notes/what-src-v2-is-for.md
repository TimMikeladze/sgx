---
kind: concept
title: What src/v2 is for
status: proposed
anchors:
  - src/v2/
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

The product (docs/v2/design.md): notes as Markdown in `.sgx/notes`, sessions read from agent transcripts, the atlas of areas, `ask`, briefs pushed through hooks, the review packet, and the v2 web UI. Since v1 was removed, `src/cli.ts` hands every command to `src/v2/cli.ts`; the rest of `src/` is the index, parser and git mining it runs on.
