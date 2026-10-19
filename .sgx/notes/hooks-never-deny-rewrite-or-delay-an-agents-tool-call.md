---
kind: rule
title: "Hooks never deny, rewrite or delay an agent's tool call"
status: proposed
anchors:
  - src/v2/hook.ts#handleHook@1wof9qk9
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

On Payload, the guard denying greps cost 110 turns against plain Claude Code's 89, and nudging cost 137. A denial is a turn: the agent treats it as a failure and re-issues the call another way. Context may be added; a call is never refused. Explicit team policy, if it is ever wanted, is a separate feature with its own switch.
