---
kind: decision
title: Push is the default wiring for Claude Code
status: retired
anchors:
  - src/v2/init.ts#mergeClaudeSettings@afvqsdkj
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

Context: classic mode (MCP tools, map, guard) cost +17% on narrow tasks; transparent and auto modes were cheaper but auto still denies. Decision: `sgx init --claude` wires push (hooks that add context, no guard, no MCP server). Consequence: anything that only reaches the agent through the MCP server, such as `.sgx/instructions.md` from `sgx improve --apply` and the `mindmap` tool the tour prompts call, does not reach it in the default mode. Push itself came out +9% cost at n=3 on Payload, so it is the least bad wiring, not a win.
