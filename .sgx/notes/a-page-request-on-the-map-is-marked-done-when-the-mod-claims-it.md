---
kind: gotcha
title: A page request on the map is marked done when the mod claims it, not when it is answered
status: proposed
anchors:
  - src/map/agent.ts#AgentStore.claim@2v59z0ok
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

`claim` sets the inbox row's status to 'done' for every row it returns. If the mod crashes or the turn fails after claiming, the page still shows the request as handled. Claimed and completed need separate states.
