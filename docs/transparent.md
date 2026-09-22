# Transparent mode: sgx without a footprint

## Why

The A/B (docs/token-budget.md, phases 6–9) found that sgx answers as well as plain Claude Code but
costs 13–17% more on narrow tasks. Per run, the tools return *less* than grep and Read (−7 to −12%).
The extra spend is context re-read on every turn: +59–63% cache reads. That is the ~3.5k tok of
schemas, routing text and repo map, times 9–12 turns (≈ +32k tok, ~¾ of the gap), plus ~1.7 extra
turns spent learning the tools and recovering from denials.

The cost comes from sgx asking the agent to learn it. In transparent mode the agent doesn't have
to: it keeps its own habits, and sgx answers underneath.

## What it does

Claude Code's PreToolUse hook can rewrite a call (`updatedInput`), not only deny it. That was
checked with `claude -p` 2.1.278: a Bash command was replaced before it ran, and the agent saw the
replacement's output.

| Call | Transparent mode |
|---|---|
| Bash: one grep, rg or `git grep` over indexed code (optionally `\| head -N`, after any `cd`) whose flags sgx can honour, **with more than 40 hits** (`TRANSPARENT_SEARCH_HITS`, `SGX_TRANSPARENT_SEARCH_HITS`) | **rewritten** to `sgx search` with the same pattern, case, `--include`, `-w` and limit, plus a one-line note saying so. Same turn, grouped output. A smaller search runs as written |
| Bash: a search sgx cannot reproduce (`-l`, `-c`, `-o`, `-v`, other pipes, unknown flags) | allowed, unchanged |
| Bash: `cat` of one file over 400 lines | rewritten to `sgx outline <file>` with a note; files up to 400 lines are allowed |
| Bash: a search over a registered sibling's files | rewritten the same way, with `--root` pinned to that repository; its own graph counts the hits |
| Bash: `ls`, `find`, `tree` over indexed code | **denied, with the file listing as the reason** — the same answer the classic guard's denial carries, so the two modes agree; `-name` filters the walk, and a sibling repository's path is answered from its graph |
| Bash: `sed -n a,bp`, `head -n`, `tail -n` over at most 250 lines | allowed; a wider span is rewritten to the outline |
| Built-in Grep, `output_mode: content`, over indexed code, more than 40 hits | **denied, with sgx's search result as the reason**: the answer arrives in the same turn (the tool cannot be swapped for another) |
| Built-in Grep listing files or counts | allowed: already cheap |
| Built-in Glob, `ls`, `list_directory` | **denied, with the file listing as the reason** (paths, line counts, the glob's pattern applied): the tool cannot be swapped, so the answer arrives in the same turn, like Grep's content mode |
| Built-in Read without a range | allowed up to 400 lines (`TRANSPARENT_READ_LINES`); above that, denied with the outline as now |
| Built-in Read with a range | as in the classic guard: ≤ 250 lines, session tally, reset by an edit |
| SessionStart | prints nothing (no routing lines; no map unless `SGX_START_MAP_BUDGET` is set) |
| PreToolUse on Edit/Write | the pre-edit brief: the symbol under the edit, its callers with confidence, covering tests, co-change partners — five lines, once per body per session (`sgx hook pre-edit`) |
| PostToolUse on Read | the prefetch: the closest covering test and the strongest caller of the file read, with their symbol names (`sgx hook post-read`) |
| MCP server | not installed. `sgx init --claude --transparent` writes hooks only |

A pattern is carried over only when its meaning survives the move:
- **Fixed strings** (`-F`, or a pattern with no metacharacters) become literal queries.
- **Extended and ripgrep patterns** (`-E`, `egrep`, `rg`, `grep -P`) become `/re/`.
- **Basic grep patterns** are translated: `\|`, `\(`, `\)`, `\{`, `\}` gain their extended meaning, and a bare `+ ? | ( ) { }` is escaped.
- **Case** follows the tool: grep is case-sensitive unless `-i`, and rg is too unless `-i` or `-S`.
- Anything else is left alone.

## Other agents

- **opencode:** `sgx init --opencode --transparent` writes the plugin alone, with no MCP server and
  no AGENTS.md block. The plugin calls `sgx guard --transparent`, swaps `output.args.command` on a
  rewrite, and throws the answer for its grep, which always returns lines.
- **fx:** `sgx shims --transparent` writes wrappers that print sgx's answer in the command's place.
  Exit 3 and 4 from `sgx shim` become grep's 0 and 1.
- **Codex:** keeps the classic guard. Its hooks were not checked for `updatedInput`, because the
  account was at its usage limit.

## What was measured (2026-09-21)

| Cost against plain Claude Code | sgx, 12 narrow tasks | shop-mcp, 12 narrow tasks | sgx, 4 wide tasks |
|---|---|---|---|
| Classic (MCP tools, routing, map, deny-with-advice) | +17% | +13% | **−11%** |
| Transparent, every search rewritten | +16% | +3% | — |
| Transparent, searches over 40 hits | **+1%** | **−5%** | +10% |

Each cell is 24 matched runs (2 per task per arm; the wide set 8). Quality was equal or better
in every configuration, and every check passed.

- **Rewriting every search did not pay.** The agent needs grep's raw lines on a narrow task. sgx's
  grouped output, capped at a few lines per symbol, sent it to Read the files instead: 58 Reads
  against 46. Only searches large enough for their raw output to be the expensive part are
  replaced now.
- **With the threshold, transparent mode is neutral on narrow tasks.** It adds no context, and
  only 4 calls across 48 runs were changed.
- **Classic wins wide tasks because the agent uses sgx on purpose.** There, `show` replaced
  nearly every Read: 2 Reads against 53. Transparent mode cannot do that, since the agent keeps
  its own Reads. So the two modes are complementary: transparent does no harm on everyday work,
  and classic is where sgx pays for repository-wide questions.

## Push mode: the default since 2026-09-22

`sgx init --claude` installs the push hooks (pre-edit brief, post-read prefetch, post-edit check,
post-shell) and no guard: on payload the guard's denials cost 21 turns over nine tasks while the
hooks alone came in under plain Claude (docs/superpowers/plans/2026-09-21-agent-harness.md §4).
`--auto` adds the guard below, and `sgx.json` `"wiring"` remembers the last mode a flag chose.

Measured on payload (9,142 files, nine tasks, one run per arm, `docs/ab/2026-09-22-payload*.jsonl`):

| Wiring | turns | tokens (input + cache + output) | cost | checks |
|---|---|---|---|---|
| plain Claude Code | 89 | 2,683,870 | $1.67 | 6/6 |
| push | 81 | 2,679,650 | $1.65 | 6/6 |
| push + guard denying (`--auto`) | 110 | 3,079,622 | $1.92 | 6/6 |
| push + guard nudging (`SGX_GUARD=nudge`) | 137 | 4,450,718 | $2.21 | 6/6 |

The guard saves tokens per call and loses them per run: 90% of a run's tokens are cache reads of
the context resent every turn, so the turn a refusal costs outweighs the lines it saved. On the
small repositories below the same guard measured −4% to −25%; both are real, and the difference
is that on a large repository the agent's own grep is already precise.

## Auto mode: the default from phase 11 to 2026-09-22

Neither mode won everywhere, so sgx now decides per session (`src/claude/adaptive.ts`):

- **Start transparent.** No context at session start, and small searches run raw.
- **Turn wide on evidence:**
  - the prompt asks about the whole repository (`WIDE_PROMPT`: "every", "all the callers", "audit",
    "which modules", …), seen by the UserPromptSubmit hook; or
  - the agent has read `WIDE_FILES` (5) distinct files or run `WIDE_SEARCHES` (5) searches, counted
    once per call even with twin hooks.
- **A wide session gets one note,** once, as hook `additionalContext` (checked live: Claude Code
  shows it to the model). It names `sgx search`, `sgx outline` and `sgx show @handle` as shell
  commands, so there are no MCP schemas to carry. From then on, a whole read of a file over 200
  lines gets its outline, with the `show` command to follow.

| Cost against plain | sgx narrow | shop-mcp narrow | wide |
|---|---|---|---|
| Classic | +17% | +13% | −11% |
| Transparent (> 40 hits) | +1% | −5% | +10% |
| **Auto** | **−4%** | **−7%** | **−25%** |

Auto was cheaper than plain on 18 of the 24 narrow tasks and on all 4 wide ones. Scores were
equal or higher (9.78 vs 9.54, 9.74 vs 9.67, 9.03 vs 9.03), and all 32 checks passed. On the wide
set the agent, once told, answered with `sgx search` and targeted ranges: 1 Read against the plain
arm's 53, in 8 turns against 14.

`sgx init --claude` (and `--global`) now installs auto mode; `--classic` and `--transparent` are
still there. opencode, fx and Codex keep their current wiring: auto needs a way to add context
mid-session, and it has only been built for Claude Code's hooks.

## How it is measured

`bun run ab --sgx-mode transparent`: the sgx arm's clone is wired with
`sgx init --claude --transparent` instead of the MCP server. `--tasks scripts/ab-tasks-wide.ts`
runs the wide set. Rows are in `docs/ab/2026-09-21-{transparent,transparent-v2,shop-mcp-transparent,shop-mcp-transparent-v2,wide-transparent,wide-classic}.jsonl`.
