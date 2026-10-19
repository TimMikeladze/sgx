---
kind: concept
title: What test is for
status: proposed
anchors:
  - test/
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

Shared test helpers and fixtures: `makeTempRepo` and `copyFixture` build throwaway git repositories, `fixtureWithHistory` adds commits, and `test/fixtures/` holds the mini multi-language repo, the fake fx agent, GitHub API fixtures and recorded semantic judgements. Unit tests live beside the code they test.
