# A/B: sgx against plain Claude Code, per task

Phase 5 (docs/token-budget.md) measured three read-only tasks on haiku, once each. That says
exploration is cheaper; it does not say where sgx loses, whether the answers are as good, or what
edits cost. This harness answers those, cheaply enough to rerun after every change that could move
them.

## What one run is

`bun run ab` runs every task in `scripts/ab-tasks.ts` twice: once with sgx, once without.

- **Same prompt, same model, same tools.** `claude -p --model sonnet`, tools
  `Bash,Read,Edit,Write,Grep,Glob,ToolSearch` (no subagents: a subagent's spend hides in one call),
  `--setting-sources project --strict-mcp-config`, so nothing from the user's own settings,
  plugins, global hooks or CLAUDE.md reaches either arm. Checked: with those flags a probe
  sees none of them.
- **Each run gets a fresh clone** of HEAD in the scratch directory, `node_modules` linked in.
  - The **sgx arm** keeps the repo's `.mcp.json` and `.claude/settings.json` (MCP server, guard,
    session-start map) and is indexed before the agent starts.
  - The **plain arm** has both files removed in a commit, so `git status` is clean in both.
- **Bug tasks** commit a seeded bug first (same commit in both arms). The prompt pastes the real
  failing test output, as a person would.
- **Caps:** `--max-budget-usd 1.5` and `--max-turns 40` per run. A capped run counts as a failure.

## What is recorded

One JSONL row per run, in `docs/ab/<date>.jsonl`: cost, turns, input/cache/output tokens, wall
time, tool calls by name, and the characters each tool returned (this settles what `show` costs
next to `Read`). For edit tasks the row also has the diff and whether the task's check command
passed.

## Correctness

Every task carries an **answer key**, written with the task. Explore and bug tasks list the facts
a right answer has. Edit tasks list what the change must do, and each has a check command
(typecheck plus the relevant tests) that runs after the agent finishes.

A **judge** (`claude -p --model sonnet`, no tools) answers a checklist, not a grade: for each key
point and each answer, is it there and right (yes/no), and how many wrong claims does each make.
Score = 10 × points hit / points − one per wrong claim, floored at 0. A holistic 0–10 moved by up to
4 points when the same answers were judged again. The checklist moved by 0.0 over 3 re-judgings of
24 answers (`bun run ab --rejudge 3 --from <jsonl>` measures it).

- The judge is **blind**. Handles (`@a1b2c`), tool names and the word sgx are stripped from both
  answers, and A/B order is random per task.
- For edit tasks the judge also sees the diff and the check result. A failed check caps the
  score at 3.

## Cost control

- There is one run per arm per task by default (`--repeat N` for more). Twelve tasks come to 24
  agent runs and 12 judge calls.
- Runs go four at a time. Each row is saved as its run finishes, and a rerun skips rows already
  saved, so a failure costs one run, not the batch.
- `--env K=V` sets the sgx arm's environment, for ablations: `--env SGX_START_MAP_BUDGET=0` ran
  the sgx arm without the repo map.
- Repeats are adaptive: after `--repeat 2`, a third run only where the two arms' cost ranges
  overlap (`--repeat 3 --only …`).
- `--only <id,...>` reruns selected tasks, and `--judge-only <file>` re-judges saved rows
  without rerunning agents.

## Other repositories

`--repo <path> --tasks <file>` runs a task file against another repository: the clones come from
that repository, `node_modules` is linked from it, and a repository without sgx wiring gets
`sgx init --claude` in the sgx arm's clone, committed before the agent starts. Results still land
in this repository's `docs/ab/`. `scripts/ab-tasks-shop-mcp.ts` is the set for `../shop-mcp`.

In `--sgx-mode auto` the session-start hook adds no map (docs/transparent.md), so an sgx arm on a
repository whose files are short is close to plain Claude with the guard: the 2026-09-22 shop-mcp
run cost 7% more for the same score, with two guard answers in ten tasks.

## Harvesting tasks from history

`bun run ab --harvest [--repo <path>] [--since 30] [--limit 20]` prints the recent commits as
unticked task candidates: the kind a conventional-commit subject implies, the code symbols the
diff touched (from recall's links), the tests the graph says cover them, and a check command.
A person picks the ones worth a task and writes the prompt and answer key **from the code**; the
commit message is a hint, never the key. This is how the set grows past what was written by hand
(docs/superpowers/plans/2026-09-21-agent-harness.md §2).

Each row also counts the calls the guard refused (`denied`), by tool.

## Tasks

The mix is 4 explore, 3 bug hunts, 3 single edits and 2 multi-file refactors (`scripts/ab-tasks.ts`).
