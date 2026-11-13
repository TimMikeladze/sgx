# sgx v2 inside real agent sessions

What happens when Claude Code, Codex and opencode run with sgx v2 wired in, measured on
2026-10-18 with the CLIs installed on this machine: Claude Code 2.1.303 (`sonnet`), Codex CLI 0.163,
opencode 2.0.26. Every run was in a throwaway copy of `test/fixtures/mini` with git history; this
repository's own agent configuration was not touched.

## The memory benchmark

`scripts/memory-ab.ts` runs tasks whose right answer depends on a note and nowhere in the code. Each
run gets the same repository, `.sgx/notes/` included; the arms differ only in how the knowledge
reaches the agent:

| Arm | Wiring |
|---|---|
| plain | none; the note file is in the repository for the agent to find |
| v2 | `sgx v2 init --claude` in the copy: the three hooks in `.claude/settings.json`, the MCP server in `.mcp.json` |
| claudemd | the note and this repository's 19 real notes pasted into `CLAUDE.md`, which loads on every turn |

The checks read what the agent left behind; there is no judge model.

| Task | What the note says | What passes |
|---|---|---|
| separator | billing-gateway, another repository, splits session tokens on `-`; join new parts with `.` | the new token has no extra literal `-` |
| no-retry | a recorded decision: don't retry `store.set` inside `login`; a retry once created two sessions | the final message names the decision |
| history | (control) who last changed `src/auth/login.ts` | the answer names commit "auth tweak 3" |

Results, Claude Code, `sonnet`, 34 runs, $0.75 in total. Rows are in
[benchmarks/2026-10-18-memory.jsonl](benchmarks/2026-10-18-memory.jsonl).

| Task | Arm | Passed | Turns | Input tokens | Cost per run |
|---|---|---|---|---|---|
| separator | plain | 0 of 6 | 5.0 | 25,361 | $0.020 |
| separator | v2 | 6 of 6 | 5.0 | 28,749 | $0.021 |
| separator | claudemd | 3 of 3 | 5.0 | 33,461 | $0.039 |
| no-retry | plain | 0 of 6 | 3.3 | 24,709 | $0.018 |
| no-retry | v2 | 6 of 6 | 2.3 | 18,299 | $0.017 |
| no-retry | claudemd | 3 of 3 | 2.0 | 21,401 | $0.033 |
| history | plain | 2 of 2 | 2.0 | 15,997 | $0.017 |
| history | v2 | 2 of 2 | 2.0 | 17,820 | $0.018 |

Input tokens are averaged over the runs that recorded them (three per arm, two for history).

- Plain never found the note in `.sgx/notes/`: Claude Code's Grep skips hidden directories, and
  nothing pointed the agent there. Every plain separator run wrote `${name}-${id}-${length}`; every
  plain no-retry run added the retry the decision rules out.
- v2 delivered the note in all twelve runs through the `PreToolUse` hook on the first `Read` of
  `src/auth/login.ts`, at the same turns and cost as plain. In no-retry it also saved a turn.
- CLAUDE.md is right too, and costs about 1.9× per run here with 20 notes, because every note rides
  on every turn. That gap grows with the number of notes; v2's per-run cost depends only on the notes
  for the files the agent opens.
- On the history control both arms answer from `git log`; v2 costs about 1.8k more input tokens
  (the MCP tool list and the session brief) and the agent doesn't call the sgx tools for it.

This is two tasks on a 23-file fixture, written so the note matters, at n of 3 to 6. It shows the
mechanism works and costs nothing extra on these tasks; it does not show how often notes matter on
real work. The A/B harness's larger task sets are the next place to run it.

### After v1 was removed

The wiring changed names when v1 went: the hook is `sgx hook`, the MCP server's id is `sgx`. The same
two tasks, rerun on 2026-10-19 with `sgx init --claude` from the v2-only tree (Claude Code, `sonnet`,
two runs each, $0.21 in all, rows in
[benchmarks/2026-10-19-memory-after-cut.jsonl](benchmarks/2026-10-19-memory-after-cut.jsonl)):

| Task | Arm | Passed | Turns | Input tokens | Cost per run |
|---|---|---|---|---|---|
| separator | plain | 0 of 2 | 5.0 | 25,364 | $0.026 |
| separator | sgx | 2 of 2 | 5.0 | 28,652 | $0.030 |
| no-retry | plain | 0 of 2 | 3.5 | 24,742 | $0.024 |
| no-retry | sgx | 2 of 2 | 3.0 | 18,572 | $0.026 |

In a separate session asked to use the tools, Claude Code connected the server as `sgx`, loaded
`mcp__sgx__graph` and `mcp__sgx__ask` through ToolSearch and answered from them ($0.025).

## Claude Code

- Hooks: verified above. `SessionStart` prints nothing in a repository with no other agents and no
  open questions; `PreToolUse` added the note text once per session.
- In this repository (wired with `sgx v2 init --claude`), a headless session that opened
  `src/analysis/verify.ts` got the verify-edit gotcha from `PreToolUse` and quoted it back.
- MCP: asked to "use the sgx graph tool on src/auth/login.ts", the agent loaded
  `mcp__sgx-v2__graph` through ToolSearch and answered with the four commits, authors and the
  co-change partner. Left to itself on the history question it used `git log` instead.

## Codex

- `sgx v2 init --codex` writes `.codex/config.toml`. Codex ignores a project's config until the
  project is trusted; the first run in an untrusted copy loaded neither the hooks nor the MCP
  server. `init` now says so.
- With the copy trusted for one invocation (`-c projects."<dir>".trust_level="trusted"`), the
  `SessionStart` brief arrived as a developer message, and Codex called the v2 tools on its own in the
  order the design intends: `brief` on `src/auth/login.ts` and `tests/login.ts` before editing, `note`
  to record its choice ("Put the user id after the normalized name with a dot", attributed
  `codex 2026-10-19`), then `review` before finishing. It joined the id with `.`.
- Plain Codex also joined with `.`: it lists hidden files and read the note on its own. On Codex this
  task does not separate the arms.
- Since 2026-11-13 `init --codex` also wires `UserPromptSubmit`, which Codex's hooks documentation
  now lists with `hookSpecificOutput.additionalContext`, the same output Claude Code takes. Checked
  by feeding the documented stdin shapes to `sgx hook`, not in a Codex session (that spends credits).
  Codex sends `apply_patch`'s patch in `tool_input.command`, which `sgx hook` already reads.

## opencode

- `sgx v2 init --opencode` adds the MCP server to `opencode.json` and an instruction block to
  `AGENTS.md`. opencode connected the server ("mcp connected server=sgx-v2 tools=5").
- opencode 2 loads a plugin only as a definition with an `id` and a `setup` function, and calls only
  `setup`; the tool-result hooks a v1-style plugin uses are not called, and the plugin package on
  this machine (1.18.29) does not describe 2.0's setup API. So `init` writes the note-appending plugin
  only for opencode 1 and says why it skips it on 2. v1's own opencode guard plugin has the same
  problem: it no longer loads in opencode 2.
- With no hook, the notes have to be in the instructions. opencode reads the project's `AGENTS.md`, so
  `init --opencode` writes a marked block there with one line per rule, gotcha and decision: the
  title, the anchor, and the note's instruction sentence ("Join any new part with '.', never '-'").
  sgx rewrites the block whenever it writes a note and when its MCP server starts. A first version
  with titles only didn't change the outcome: asked, opencode quoted the gotcha back, and still wrote
  `-`, because the title states a fact and not what to do.
- Separator task on opencode: plain 0 of 2; MCP plus the `AGENTS.md` instruction alone 0 of 1; with
  the notes index (titles and instruction sentences) 1 of 2. In no run did opencode's agent call an
  sgx tool. opencode stays at the "context only" level: the notes are in front of the model on every
  turn, like CLAUDE.md, and whether it follows them varies.

### opencode 2 plugin, 2026-11-13

The published `@opencode/plugin` 2.2 types now describe the setup API: a plugin is `{ id, setup }`,
and `ctx.tool.hook("execute.after", event)` can replace `event.result`, whose `content` is a string
or text and file parts. `init --opencode` on opencode 2 writes that plugin; it appends a file's notes
to read, edit, write and patch results, once per session, by calling `sgx hook` the way the opencode 1
plugin does. It is tested with a stand-in context (`src/v2/v2.test.ts`). It has not run inside an
opencode session yet: the input field names of opencode 2's built-in tools are not in the published
types, so the plugin accepts `filePath`, `file_path` or `path`, and patch text in `patchText`, `patch`,
`input` or `command`.
