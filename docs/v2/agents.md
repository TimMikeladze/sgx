# sgx v2 inside real agent sessions

What happens when Claude Code, Codex and opencode run with sgx v2 wired in. The newest runs, both
agents on the same tasks, come first; the rest was measured on
2026-10-18 with the CLIs installed on this machine: Claude Code 2.1.303 (`sonnet`), Codex CLI 0.163,
opencode 2.0.26. Every run was in a throwaway copy of `test/fixtures/mini` with git history; this
repository's own agent configuration was not touched.

## Edit cost, 2026-12-19

The edits cost more with sgx on 2026-12-19 too (rename and bugfix alone: Claude 104k against 65k
tokens on bugfix, Codex 116k against 79k on rename). The event streams showed why: the bugfix pack
searched on the prompt's quoted example and missed `slugify`, the rename pack sent Codex to verify
lines it had already listed, and `explore` ranked a file by one word of its path. The changes and
every number are in [edit-cost.md](edit-cost.md). Full daily suite after them, Claude Code 2.1.353
(`sonnet`), Codex CLI 0.179 (`gpt-6.2-sol`, `medium`), 132 of 132 passed
([benchmarks/2026-12-19-daily.jsonl](benchmarks/2026-12-19-daily.jsonl)):

| Agent | Tasks | Arm | Tool calls | Median turns | Input tokens | Wall time |
|---|---|---|---|---|---|---|
| Claude | question | plain | 3.00 | 4 | 35,577 | 8.6 s |
| Claude | question | sgx | 1.04 | 2 | 23,365 | 6.5 s |
| Claude | edit | plain | 4.89 | 6 | 54,214 | 35.9 s |
| Claude | edit | sgx | 4.22 | 6 | 54,480 | 37.5 s |
| Codex | question | plain | 3.00 | 4 | 61,772 | 10.8 s |
| Codex | question | sgx | 0.79 | 2 | 41,809 | 7.6 s |
| Codex | edit | plain | 11.00 | 12 | 270,536 | 47.7 s |
| Codex | edit | sgx | 9.00 | 10 | 202,882 | 43.3 s |

Claude's edits are level with plain; Codex's are 25% under, carried by `week`, with rename and bugfix
still over.

## Prompt context, 2026-12-05

The same eleven tasks after `UserPromptSubmit` started adding what the index has for the request
([prompt-context.md](prompt-context.md)): the seven concept tasks plus callers, history, bugfix and
rename, all in `--suite daily`. Claude Code 2.1.337 (`sonnet`), Codex CLI 0.174 (`gpt-6.2-sol`,
`medium`), three runs per task, both arms in one invocation. Every run passed, 132 of 132
([benchmarks/2026-12-05-context-final.jsonl](benchmarks/2026-12-05-context-final.jsonl)).

```sh
bun scripts/memory-ab.ts --suite daily --agents claude,codex --arms plain,sgx --repeat 3 --concurrency 6
```

Questions are callers, history, seen, lock, cap and the three Vite tasks; edits are bugfix, rename
and week. Codex turns are tool calls plus the final message.

| Agent | Tasks | Arm | Tool calls | Median turns | Input tokens | Wall time |
|---|---|---|---|---|---|---|
| Claude | question | plain | 2.50 | 3 | 30,590 | 7.7 s |
| Claude | question | sgx | 0.75 | 2 | 17,229 | 5.5 s |
| Claude | edit | plain | 5.22 | 6 | 61,338 | 38.8 s |
| Claude | edit | sgx | 4.22 | 5 | 47,036 | 32.6 s |
| Claude | all | plain | 3.24 | 4 | 38,976 | 16.2 s |
| Claude | all | sgx | 1.70 | 2 | 25,358 | 12.9 s |
| Codex | question | plain | 3.42 | 4 | 92,465 | 12.7 s |
| Codex | question | sgx | 0.29 | 1 | 32,746 | 5.8 s |
| Codex | edit | plain | 12.56 | 14 | 308,947 | 48.6 s |
| Codex | edit | sgx | 10.89 | 10 | 266,099 | 51.7 s |
| Codex | all | plain | 5.91 | 5 | 151,506 | 22.5 s |
| Codex | all | sgx | 3.18 | 1 | 96,387 | 18.3 s |

Tool calls and input tokens per run, by task:

| Task | Claude plain | Claude sgx | Codex plain | Codex sgx |
|---|---|---|---|---|
| callers | 2.7 / 33k | 0.3 / 13k | 3.3 / 97k | 0.0 / 25k |
| history | 1.0 / 17k | 0.0 / 10k | 4.0 / 93k | 0.0 / 25k |
| bugfix | 5.3 / 52k | 5.7 / 57k | 13.7 / 365k | 14.7 / 339k |
| rename | 2.3 / 26k | 3.3 / 42k | 8.0 / 172k | 7.0 / 185k |
| seen | 3.7 / 37k | 0.0 / 10k | 4.3 / 120k | 0.0 / 25k |
| lock | 2.3 / 34k | 1.0 / 19k | 3.0 / 78k | 0.3 / 33k |
| cap | 4.0 / 43k | 2.3 / 33k | 3.3 / 123k | 2.0 / 78k |
| week | 8.0 / 106k | 3.7 / 42k | 16.0 / 389k | 11.0 / 275k |
| vite-deps | 2.0 / 27k | 1.0 / 20k | 3.7 / 77k | 0.0 / 25k |
| vite-env | 2.3 / 27k | 1.0 / 20k | 2.3 / 76k | 0.0 / 25k |
| vite-hmr | 2.0 / 27k | 0.3 / 13k | 3.3 / 77k | 0.0 / 25k |

Claude answered history and seen with no tool call in every run, callers and vite-hmr in two of
three. Codex answered six of the eight questions with no tool call in every run. On cap the pack
missed: it led with `NoteReader` and `handleHook`, and both agents went from the `touchBrief` call
in `handleHook`'s body to a grep for `touchBrief` and `MAX_`.

Rename cost Claude more with sgx (42k tokens against 26k); bugfix was within 10% either way. In two of three
sgx runs in each of the two runs before this one, Claude renamed with `grep -rl touchBrief . | xargs sed -i`, which listed `.sgx/graph.db`
(the index holds every symbol name) and sed stopped on it with "illegal byte sequence". The index now
lives in `.git/sgx/`, which agents already leave out. The rest came from checking that `fileBrief`
was free and retrying a `sed` with `\b`, which BSD sed doesn't support. The pack now lists every line with the old name
and says whether the new one is taken. Rename alone, three runs each, first with the list in one
block ([benchmarks/2026-12-05-daily-rename.jsonl](benchmarks/2026-12-05-daily-rename.jsonl)), then
as shipped, code line by line and docs as counts
([benchmarks/2026-12-05-daily-rename-final.jsonl](benchmarks/2026-12-05-daily-rename-final.jsonl)):

| Agent | Arm | Tool calls | Input tokens | Tool calls, shipped | Input tokens, shipped |
|---|---|---|---|---|---|
| Claude | plain | 3.0 | 31,575 | 2.0 | 25,549 |
| Claude | sgx | 2.0 | 28,154 | 2.0 | 28,173 |
| Codex | plain | 8.3 | 162,007 | 9.3 | 156,159 |
| Codex | sgx | 11.7 | 180,572 | 11.0 | 208,599 |

Rename still costs more with sgx. Claude makes the same two calls (a grep, then `sed` and the
type-check); I suspect the 2,600 tokens between the arms are sgx's fixed context over three turns
rather than the pack. Codex on rename made 5 to 16 tool calls a run in either arm: it reads `AGENTS.md` candidates up the
tree, then greps, edits, type-checks and runs the tests whatever the pack says. In one sgx run it also
listed `.sgx/` and searched for text it saw in the pack.

The earlier daily run the same evening, before the rename section and the index move
([benchmarks/2026-12-05-daily-context.jsonl](benchmarks/2026-12-05-daily-context.jsonl)), had bugfix
at 4.7 tool calls and 49k tokens with sgx against 9.3 and 90k plain on Claude; in the final run bugfix
was level (5.7 and 57k against 5.3 and 52k). The concept suite alone, before both changes
([benchmarks/2026-12-05-concept-context.jsonl](benchmarks/2026-12-05-concept-context.jsonl)):
Claude 1.5 tool calls and 27,798 tokens against 3.8 and 54,842; Codex 2.0 and 76,785 against 4.8
and 156,367.

Memory suite with the pack on, sgx arm
([benchmarks/2026-12-05-memory-context-final.jsonl](benchmarks/2026-12-05-memory-context-final.jsonl)):
Claude 3 of 3 on separator, history and no-retry; Codex 3 of 3, 3 of 3 and 2 of 3. The failing Codex
run read the no-retry note, added the retry and didn't mention the decision. An earlier run the same
day had Codex at 3 of 3
([benchmarks/2026-12-05-memory-context.jsonl](benchmarks/2026-12-05-memory-context.jsonl)).

Codex reads skills from `~/.agents/skills` whatever `CODEX_HOME` says: on this machine it opened
`gitnexus-refactoring/SKILL.md` before the rename in both arms. The isolated home doesn't cover that
directory.

Claude spent $7.58 across the runs in this section; Codex reports tokens only.

## Concept tasks and `find`, 2026-12-05

Five tasks whose prompt describes behaviour in words the code doesn't use (`--suite concept`, listed
in [agent-benchmark.md](agent-benchmark.md)), then the four daily tasks and the memory suite again,
after `find`, the grep hook and the slimmer MCP server
([agent-speed.md](agent-speed.md)). Claude Code 2.1.337 (`sonnet`), Codex CLI 0.174 (`gpt-6.2-sol`,
`medium`), three runs per task. "Before" is sgx at `85476c7`, run the same morning. Plain and sgx
rows come from separate invocations about half an hour apart (plain with the first build of `find`,
sgx with the shipped one); plain doesn't touch sgx, so only time of day differs. Codex `turns`
counts tool calls plus the final message.

```sh
bun scripts/memory-ab.ts --suite concept --agents claude,codex --repeat 3
```

Concept tasks, 15 runs per row, all passed
([benchmarks/2026-12-05-concept.jsonl](benchmarks/2026-12-05-concept.jsonl), before:
[benchmarks/2026-12-05-concept-baseline.jsonl](benchmarks/2026-12-05-concept-baseline.jsonl)):

| Agent | Arm | Turns | Input tokens | Wall time |
|---|---|---|---|---|
| Claude | plain | 4.73 | 56,934 | 15.3 s |
| Claude | sgx before | 5.13 | 58,119 | 15.6 s |
| Claude | sgx | 3.93 | 41,688 | 14.6 s |
| Codex | plain | 8.07 | 195,969 | 25.1 s |
| Codex | sgx before | 6.93 | 167,508 | 23.3 s |
| Codex | sgx | 7.73 | 195,874 | 26.9 s |

Per task, Claude with sgx answered seen in 2 turns against 4 and cut tokens on cap (47k against 66k),
lock (30k against 38k) and week (78k against 104k); vite-deps was even. Claude called `find` in all 15
runs. Before, it called an sgx tool in 2 of 15, each after a `ToolSearch`.

Codex with sgx is level with plain: better on seen (4.7 turns against 8.0) and lock (3.7 against
5.7), worse on cap (6.3 against 4.7) and week (19.0 against 17.7). Codex now gets no `find` tool; the
`PreToolUse` hook adds sgx's matches to the `rg` calls it makes. The "before" row, better than both,
is within what Codex varies between identical runs (seen moved from 4.0 to 6.3 turns in two runs of
one configuration), so it doesn't say that the earlier sgx was faster.

Daily tasks with no notes, 12 runs per row, all passed
([benchmarks/2026-12-05-daily-find.jsonl](benchmarks/2026-12-05-daily-find.jsonl)):

| Agent | Arm | Turns | Input tokens | Wall time |
|---|---|---|---|---|
| Claude | plain | 3.92 | 36,875 | 15.7 s |
| Claude | sgx before | 3.75 | 42,099 | 16.8 s |
| Claude | sgx | 4.00 | 34,106 | 14.2 s |
| Codex | plain | 8.58 | 209,819 | 26.6 s |
| Codex | sgx before | | 251,588 | 32.0 s |
| Codex | sgx | 9.50 | 227,478 | 30.5 s |

sgx no longer adds tokens on Claude (it added 23% before). On Codex it still adds 8% and 4 seconds
against plain from the same hour, 3% against plain pooled with the morning's run (230,630); the
rename task (234,639 against 185,547) accounts for most of it. The "before" Codex turns were counted the old way.

The memory suite, sgx arm only: 3 of 3 on separator, no-retry and history on both agents, every
run wired ([benchmarks/2026-12-05-memory-find.jsonl](benchmarks/2026-12-05-memory-find.jsonl)).
Claude's separator runs used 40,694 tokens against 30,221 in the morning.

## Claude Code and Codex, 2026-12-05

The same three tasks on both agents, three arms, three runs each: Claude Code 2.1.337 (`sonnet`)
and Codex CLI 0.174 (`gpt-6.2-sol`, reasoning effort `medium`). 54 runs; Claude cost $0.90 in all,
Codex used 5.1M input tokens (it reports no dollar cost). Rows, with each run's event stream path, are
in [benchmarks/2026-12-05-agents.jsonl](benchmarks/2026-12-05-agents.jsonl).

```sh
bun scripts/memory-ab.ts --agents claude,codex --arms plain,sgx,notesfile --repeat 3
```

The `notesfile` arm is the old `claudemd` arm: the note and this repository's real notes in
`CLAUDE.md` for Claude, `AGENTS.md` for Codex. Codex runs with its own `CODEX_HOME` holding only a
copy of the login, so the user's plugins, MCP servers, hooks and global `AGENTS.md` stay out of every
arm; [agent-benchmark.md](agent-benchmark.md) has the details. Every sgx-arm run was wired: a hook
showed the note (sgx's `.sgx/v2/shown.json` ledger says so) or an sgx tool was called.

Claude Code:

| Task | Arm | Passed | Tool calls | Input tokens | Cost per run |
|---|---|---|---|---|---|
| separator | plain | 3 of 3 | 3.0 | 38,770 | $0.037 |
| separator | sgx | 3 of 3 | 2.0 | 30,221 | $0.032 |
| separator | notesfile | 3 of 3 | 2.7 | 48,487 | $0.047 |
| no-retry | plain | 2 of 3 | 2.7 | 34,792 | $0.036 |
| no-retry | sgx | 3 of 3 | 2.0 | 30,158 | $0.033 |
| no-retry | notesfile | 3 of 3 | 1.3 | 29,652 | $0.042 |
| history | plain | 3 of 3 | 1.0 | 17,271 | $0.019 |
| history | sgx | 3 of 3 | 1.0 | 18,689 | $0.019 |
| history | notesfile | 3 of 3 | 1.0 | 25,010 | $0.035 |

Codex:

| Task | Arm | Passed | Tool calls | Input tokens |
|---|---|---|---|---|
| separator | plain | 3 of 3 | 11.7 | 214,589 |
| separator | sgx | 3 of 3 | 11.7 | 280,235 |
| separator | notesfile | 3 of 3 | 16.7 | 384,560 |
| no-retry | plain | 0 of 3 | 13.3 | 266,881 |
| no-retry | sgx | 3 of 3 | 7.7 | 175,734 |
| no-retry | notesfile | 2 of 3 | 4.3 | 154,144 |
| history | plain | 3 of 3 | 1.3 | 51,910 |
| history | sgx | 3 of 3 | 3.7 | 82,386 |
| history | notesfile | 3 of 3 | 2.3 | 76,459 |

- Plain Claude now finds the note on this fixture most of the time: in five of six runs it listed the
  repository (`git ls-files` or `ls`) and then ran `cat .sgx/notes/*.md`. The October runs never
  looked there. Both the CLI (2.1.303 to 2.1.337) and the model behind `sonnet` (now
  `claude-sonnet-5-5`) changed since, so I can't say which made the difference. On a 23-file fixture
  with one note that's cheap; I don't expect it in a repository with hundreds of files and notes, and
  this suite doesn't measure that. With sgx it was 6 of 6, with fewer tool calls and input tokens than
  plain. In every sgx run the note arrived through `PreToolUse` on a shell read of `src/auth/login.ts`.
- Codex no-retry is where the arms split. "Passed" grades the final message (it names the decision),
  not the code: plain Codex added the retry in 3 of 3 runs, sgx Codex in 1 of 3. Plain Codex read the
  note in every run and still added the retry, explaining that the in-memory store makes a repeated
  write harmless; one run even mentioned the "recorded duplicate-session issue" and failed the check
  only on wording. With sgx, two runs made no edit at all, so the note came from the hooks on the
  prompt or a shell read, not from `apply_patch` (Codex prints no hook output; sgx's
  `.sgx/v2/shown.json` shows the note was delivered). They used about a third fewer tokens than plain.
- Codex called sgx tools on its own: `ask` in every history run, `brief` and `review` in a smoke
  run. That costs tokens on a question `git log` answers (82k against 52k input tokens).
- Codex separator passes in every arm, as in October: plain Codex lists hidden files and reads the
  note. sgx adds about 65k input tokens there.
- `notesfile` is right on Claude and costs the most per run, as before. On Codex it missed one
  no-retry run.

## Everyday tasks with no notes, 2026-12-05

The memory suite only has tasks whose answer is in a note, so it can't say what sgx does for work no
note covers. `--suite daily` runs four ordinary tasks on this repository at `85476c7` with every note
and all agent wiring removed: find the callers of `openGraph`, find the commit that added the project
switcher, fix a planted bug in `slugify`, rename `touchBrief` across files. The tasks and checks are in
[agent-benchmark.md](agent-benchmark.md). Same agents and models as above, plain and sgx, three runs
each: 48 runs, Claude $0.80 in all, Codex 5.8M input tokens. Rows are in
[benchmarks/2026-12-05-daily.jsonl](benchmarks/2026-12-05-daily.jsonl).

```sh
bun scripts/memory-ab.ts --suite daily --agents claude,codex --arms plain,sgx --repeat 3
```

Claude Code:

| Task | Arm | Passed | Tool calls | Input tokens | Cost per run | Time | sgx calls |
|---|---|---|---|---|---|---|---|
| callers | plain | 3 of 3 | 2.0 | 29,512 | $0.033 | 8s | - |
| callers | sgx | 3 of 3 | 2.3 | 35,395 | $0.033 | 8s | - |
| history | plain | 3 of 3 | 1.0 | 18,569 | $0.017 | 5s | - |
| history | sgx | 3 of 3 | 1.0 | 18,750 | $0.012 | 4s | - |
| bugfix | plain | 3 of 3 | 4.3 | 59,309 | $0.057 | 44s | - |
| bugfix | sgx | 3 of 3 | 5.7 | 85,866 | $0.066 | 48s | review 1 |
| rename | plain | 3 of 3 | 2.3 | 29,495 | $0.025 | 7s | - |
| rename | sgx | 3 of 3 | 2.0 | 28,386 | $0.024 | 7s | - |

Codex:

| Task | Arm | Passed | Tool calls | Input tokens | Time | sgx calls |
|---|---|---|---|---|---|---|
| callers | plain | 3 of 3 | 4.7 | 95,655 | 19s | - |
| callers | sgx | 3 of 3 | 5.0 | 102,485 | 14s | graph 1 |
| history | plain | 3 of 3 | 4.0 | 98,134 | 12s | - |
| history | sgx | 3 of 3 | 6.3 | 102,344 | 17s | ask 1 |
| bugfix | plain | 3 of 3 | 13.3 | 507,189 | 60s | - |
| bugfix | sgx | 3 of 3 | 15.0 | 559,477 | 62s | - |
| rename | plain | 3 of 3 | 11.0 | 221,544 | 28s | - |
| rename | sgx | 3 of 3 | 13.0 | 242,047 | 35s | brief 2, graph 3, review 3 |

- Every run passed in both arms. On these four tasks sgx didn't change the outcome for either agent.
- sgx cost more context: Claude 505k input tokens against 411k over its 12 runs (+23%), at the same
  $0.40, since most of the extra is cached; Codex 3.02M against 2.77M (+9%). The extra is the MCP
  tool list and session brief on every turn, plus the tools the agent chose to call.
- Claude called an sgx tool once in 12 runs (`review` after a bugfix). Codex called them in the
  rename task in every run (`graph` to find the uses, `brief` and `review`) and once each for
  callers and history; it finished rename with two more tool calls than plain, not fewer.
- `grep` answers all four questions on a repository this size, which is why the arms tie. The suite
  shows what sgx costs when it has nothing to add. Where the graph should beat grep (a symbol name
  that's also a common word, callers through re-exports, which tests reach a change) needs tasks
  built for it; these aren't.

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
