# sgx for agents

sgx gives Claude Code and Codex your project's memory: the decisions, rules and gotchas your team writes down, and a [tree-sitter](https://tree-sitter.github.io/tree-sitter/) index of the code. The agent gets the part it needs when it reads your prompt or opens a file. A web UI shows you what each agent did and what waits on you.

## Install

```sh
bunx sgx.sh init --claude      # hooks and the MCP server for Claude Code, in this repository
bunx sgx.sh init --codex       # the same for Codex (.codex/config.toml), plus the $sgx skill
bunx sgx.sh init --opencode    # opencode: the MCP server, a notes plugin and a notes index in AGENTS.md
bunx sgx.sh ui                 # this project in the web UI, served by the sgx daemon on 127.0.0.1:4827
```

## Before you change a file

```text
$ sgx brief src/auth/login.ts
src/auth/login.ts  (src/auth)
  - decision: Don't retry store.set inside login (proposed) [.sgx/notes/dont-retry-store-set-inside-login.md]
    A retry once created two sessions for one login. Callers retry the whole login instead.
  owners: Test Author (4)
  callers outside the file: 2 in 2 files: main src/cli.ts:3; testLogin tests/login.ts:3
  tests that reach it: tests/login.ts
```

With the hooks wired you get the same notes when you read the file; `brief` adds owners, callers and tests.

## Tools and commands

- Start with `explore` for unfamiliar features. Use the returned selectors to inspect dependencies and tests.
- Use `read` for exact source. Batch paths, path#symbol and path:start-end targets in one request.
- `find`: where the code that does X lives when you don't know its name: `path:line`, signature, the lines that matched, callers and notes.
- `ask`: how does X work, where is X, why is X like this; answers from notes, code, history and sessions.
- `brief`: notes, owners, callers and tests for the paths you are about to change.
- `graph`: everything connected to a file, symbol, commit, person, note or session.
- `trace` follows calls, jobs, events and table access. Use `reverse: true` for impact. Verify inferred links.
- `review`: the current change's reach, the tests not run since the last edit, and the notes it touches.
- `note`: record a decision, rule, gotcha or concept the next agent needs; it starts proposed.

All nine tools are available in enabled projects by default. Run `sgx doctor` to check host settings and the effective tool list. Set `mcpTools` in `sgx.json` to restrict it.

## What to get right

- Follow a rule or decision note for the file you are changing; if you think it no longer holds, say so instead of working around it.
- Leave a question note to a person. Don't decide it in code.
- Run `review` before you say you are done, and run the tests it lists as not run.

Full reference: https://sgx.sh/reference
