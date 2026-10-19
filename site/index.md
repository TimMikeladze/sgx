# sgx

sgx keeps a team's decisions, rules and gotchas as Markdown notes anchored to the code, and hands an agent the ones for a file when it opens it. Built on [tree-sitter](https://tree-sitter.github.io/tree-sitter/) and SQLite, it also reads what each agent did from its own transcripts and checks a change against the notes, callers and tests it touches.

## Write it, read it, check it

Run `bunx sgx.sh init --claude` once in a repository. These three commands are then what you, and the agent through its hooks and tools, use every day.

```text
$ sgx note decision "Don't retry store.set inside login" --on src/auth/login.ts#login --body "A retry once created two sessions for one login. Callers retry the whole login instead."
wrote .sgx/notes/dont-retry-store-set-inside-login.md (decision, proposed)
```

## Notes arrive with the file

The `PreToolUse` hook adds a file's notes to the agent's context the first time it reads or edits the file in a session. Nothing is pasted into every turn, so a hundred notes cost what the notes for the open files cost.

```markdown
---
kind: decision
title: "Don't retry store.set inside login"
status: proposed
anchors:
  - src/auth/login.ts#login@1ak66d7n
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

A retry once created two sessions for one login. Callers retry the whole login instead.
```

## Ask how, where and why

The same answers reach a person and an agent: `sgx <command>`, the MCP tools `ask`, `brief`, `graph`, `review` and `note`, and the web UI. Each answer says where it came from.

```text
$ sgx ask "how does a note reach an agent"
Notes
  decision · Knowledge lives in .sgx/notes as Markdown in git, not in a shared service [proposed]  .sgx/notes/knowledge-lives-in-sgx-notes-as-markdown-in-git-not-in-a-shared.md
    Context: v1 kept notes in graph.db (deleted by eject, never shared) and the map in one JSON file (ids collide on merge). The earlier redesign proposed a PostgreSQL service with membership and rol…
Code
  file brief.ts  src/v2/brief.ts:98
    98: /** Which notes each session has already been shown, so a note reaches an agent once per session. */
  function initV2  src/v2/init.ts:195
    233: // opencode 2 calls only a plugin's setup(), and its setup API for tool results is not published;
  function createV2Server  src/v2/mcp.ts:38
```

## Review against what the team knows

`sgx review` reads the working tree against the merge-base of the default branch and says what it reaches, which tests ran after the last edit, and which notes it touches.

```text
$ sgx review
change against HEAD on main: 1 file, 1 symbol, 1 area

Needs attention
- 1 test file that reaches this change was not run after the last edit

Areas
- src/auth: 1 file, 1 symbol

Reach
- login (src/auth/login.ts:17): 2 callers in 2 files, areas src, tests

Checks
- not run: tests/login.ts

Notes this change touches
- decision: Don't retry store.set inside login [proposed] (anchor changed: confirm it still holds) on login (src/auth/login.ts)
```

## What each agent did

sgx reads the session files Claude Code and Codex already write (`~/.claude/projects`, `~/.codex/sessions`): what was asked, the files edited, the commands run and whether a test passed after the last edit. Nothing has to be logged for it.

```text
$ sgx handoff 01a15179
...
## What changed
7 files in `docs`:
- `docs/redesign/2026-10-18-guided-understanding.md` (2 edits)
- `docs/redesign/2026-10-18-validation.md` (2 edits)
- `docs/redesign/prototype.html` (1 edit)
- `docs/redesign/2026-10-18-spatial-workspace.md` (1 edit)
- `docs/redesign/README.md` (2 edits)
- `docs/redesign/2026-10-18-redesign-proposal.md` (1 edit)
- `docs/redesign/2026-10-18-project-audit.md` (1 edit)

## Checks
- passed: `bun run typecheck > /tmp/sgx-redesign-typecheck.log 2>&1`
- passed: `bun test > /tmp/sgx-redesign-tests.log 2>&1`
- Only docs and config edited.
```

## What holds, and what does not

The index, the notes, the sessions and the UI are on your machine. Four things reach further, each only when you run it: `ask --explain` and `distill` call the `claude` CLI, `github sync` reads GitHub, and the relay you join gets session summaries.

## Before you wire anything



## Install and start

Run `bunx sgx.sh init --claude` in a repository; there is nothing to install first. It needs Bun 1.4+ and git.

```sh
bunx sgx.sh init --claude      # hooks and the MCP server for Claude Code, in this repository
bunx sgx.sh init --codex       # the same for Codex (.codex/config.toml)
bunx sgx.sh init --opencode    # opencode: the MCP server and a notes index in AGENTS.md
bunx sgx.sh ui                 # the web UI on 127.0.0.1:4827, or the next free port
```

## Links

- Reference (the full README): https://sgx.sh/reference
- Repository: https://github.com/TimMikeladze/sgx
- Agent guide: https://sgx.sh/AGENTS.md
