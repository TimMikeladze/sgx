# Agent benchmark: Claude Code and Codex, with and without sgx

`scripts/memory-ab.ts` runs Claude Code and Codex on the same tasks, each in its own throwaway copy,
with and without sgx wired in. Checks read what the agent left behind (code, test results, its final
message); there is no judge model. Results are in [agents.md](agents.md).

## Suites

`--suite memory` (the default) runs tasks whose right answer is written in a note and nowhere in the
code, on a copy of `test/fixtures/mini`. It shows whether a note reaches the agent and changes what it
does. A high score there says nothing about work where no note applies.

`--suite daily` runs ordinary work on this repository at a pinned commit (`--daily-sha`, default
`85476c7`), with `.sgx/notes`, `.claude`, `.mcp.json` and `.codex` removed from every arm. Whatever
sgx adds there comes from the code graph, history and review, not notes:

| Task | Prompt asks for | What passes |
|---|---|---|
| callers | the non-test functions under `src/` that call `openGraph` | all four named: `runV2`, `withGraph`, `serveV2Mcp`, `openProject` |
| history | the commit that added the project switcher and the module that keeps projects | `b7fde0e` and `src/v2/projects.ts` |
| bugfix | a planted bug: an apostrophe splits a note's slug | `slugify("Don't retry store.set")` is `dont-retry-store-set` and `src/v2/v2.test.ts` passes |
| rename | `touchBrief` renamed to `fileBrief` | no `touchBrief` left in `src/`, `bun run typecheck` passes |

The bug is amended into the pinned commit, so `git show HEAD` doesn't give it away. The clone gets
`bun install` once; each run links its `node_modules`.

`--suite concept` runs seven tasks whose prompt describes behaviour in words the code doesn't use, so
grepping for a name from the prompt finds nothing. Four are on this repository at the same pinned
commit, three on Vite (MIT) at `c126c33a8bf9d7b7ad0adce2a37d8b434c6a76c3`, fetched with
`git fetch --depth 1` into the work directory and never into this repository's git:

| Task | Prompt asks for | What passes |
|---|---|---|
| seen | where sgx keeps track of which notes an agent has already been given, so none is pushed twice | `ShownLedger` and `src/v2/brief.ts` |
| lock | what stops two sgx commands indexing the same checkout at the same time | `withIndexLock` and `src/index/lock.ts` |
| cap | where the cap on notes pushed when an agent opens a file is, and its value | `MAX_TOUCH`, 3 and `src/v2/brief.ts` |
| week | remember which notes a session was shown for seven days instead of two | a probe: a 3-day-old session is kept, an 8-day-old one dropped, and `src/v2/v2.test.ts` passes |
| vite-deps | where Vite decides the pre-bundled dependency cache is out of date | `loadCachedDepOptimizationMetadata` and `optimizer/index.ts` |
| vite-env | which `.env` variables reach browser code, and the default rule | `loadEnv` or `resolveEnvPrefix`, `env.ts` and `VITE_` |
| vite-hmr | where Vite decides to reload the whole page instead of hot-swapping a module | `updateModules` or `propagateUpdate` and `hmr.ts` |

`--suite daily` runs the four daily tasks and the seven concept tasks together; `--only` picks some.
Copies go under `--work` (default `$TMPDIR/sgx-memory-ab`).

## Arms

- `plain`: no wiring.
- `sgx`: `sgx init --claude` or `sgx init --codex` in the copy, and the index with its embeddings
  built before the run, as it would be in a checkout someone already works in. The index is built once
  per base copy and copied into each run, then `sgx index` there finds nothing to do.
- `notesfile`: every note pasted into `CLAUDE.md` for Claude, `AGENTS.md` for Codex. `v2` and
  `claudemd` still work as old names for `sgx` and `notesfile`.

The wiring is committed in the copy before the run, so it isn't part of the change the agent sees.

## Codex runner

`codex exec --json --ephemeral` with the model and reasoning effort pinned (`--codex-model`, default
`gpt-6.2-sol`; `--codex-effort`, default `medium`; the user default can be `xhigh`).

Codex runs with its own `CODEX_HOME` (`$TMPDIR/sgx-memory-ab/codex-home`) holding a copy of
`~/.codex/auth.json` and a `config.toml` that trusts each run's copy. Without that, the user's plugins,
MCP servers, hooks and global `AGENTS.md` load into every arm, and `--ignore-user-config` doesn't keep
plugins or `AGENTS.md` out. `-c projects."<dir>".trust_level` didn't make Codex 0.174 trust the copy
either, and `--trust` would write to `~/.codex/config.toml`. The sgx arm adds
`--dangerously-bypass-hook-trust` so project hooks run without a `/hooks` approval.

The isolated `config.toml` also sets `plugins`, `remote_plugin` and `apps` to false under
`[features]`. Codex 0.174 synced OpenAI's curated plugins (superpowers and others) into a fresh
`CODEX_HOME` and read their skills in both arms; runs before 2026-12-06 had them.

If Codex refreshes its login during the runs, the refreshed `auth.json` is copied back to
`~/.codex/auth.json`, unless that file changed while the runs were going.

Codex reports tokens, not dollars, so `costUsd` is null for Codex rows. It prints no hook output in
`--json`, so whether a hook ran is read from sgx's own files in `.sgx/v2`.

## What each row records

`pass` and `detail` from the check; `turns` (Claude: assistant messages; Codex: tool calls plus the
final message, so both count model steps); `ms`, wall time of the agent process; `toolCalls`, `inputTokens` (cache reads included),
`outputTokens`, `costUsd`; `sgxCalls` by tool; `noteSeen`; `wired` for the sgx arm (a hook wrote to
`.sgx/v2` during the run, or an sgx tool was called; a false value is printed as NOT WIRED); and
`events`, the path of the raw event stream kept beside the copy.
