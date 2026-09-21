# Proposal: spend fewer tokens, on every agent

Status: all phases built; phase 6 measured per task with a blind judge (2026-09-20, docs/ab.md). The live fx run behind the shims passes (`SGX_LIVE_FX=1`). Goal: the fewest tokens an agent spends to understand and change this code, in
Claude Code, Codex, opencode, fx and harness workers alike.

## What the history says

24 Claude Code sessions in this repository, 2,349 tool calls, ~770k tokens of tool results the agent
read, plus ~175k tokens it *wrote* as edits. Measured by replaying the transcripts (the method
`sgx improve` uses), not modelled.

| Sink | Calls | Tokens | Now |
| --- | ---: | ---: | --- |
| Shell reads/searches of indexed **code** (`sed -n`, `cat`, `grep`, `ls`) | 580 | 373k | denied by the guard since 2026-09-20, where a guard runs |
| Edits written as `python3 - <<EOF … s.replace(old, new)` | 280 | 153k *output* | untouched |
| Shell reads/greps of **Markdown** (README alone 68k) | 152 | 74k | allowed; 63% were followed by an edit of the same doc |
| Shell reads of **sibling repos** (`../jev-lang` 57k) | 157 | 60k | allowed: outside the index |
| `sgx show` | 28 | 38k | p50 **1.1k**, p90 3.8k per call |
| Test runs | 388 | 51k | p50 51 tok: already lean |
| `Read` tool | 67 | 15k | small. Earlier "334 whole-file reads" were `sed`/`cat` through Bash |
| `Edit` tool | 63 | 21k output | — |

Three findings shape everything below:

1. **Blocking only saves when sgx is cheaper.** `show` looked dearer (p50 1.1k a call against 613
   for `sed -n`), but a `show` call carries ~4 handles: per handle it is ~245 tok against ~436 for a
   shell read of code (`sgx improve`'s budget line). The real outliers are single huge bodies (p90
   3.8k), which P1 now trims.
2. **Output tokens are the hidden sink.** Heredoc edits resend the old text to match it and the new
   text to write it. Output tokens cost ~5× input.
3. **Enforcement isn't universal.** Claude Code and Codex run the hook, opencode runs the plugin, and fx
   and harness workers only get instructions. Anything that relies on the guard saves nothing on those
   two. The tools themselves have to carry the savings.

## Design rule

Every item lands first as an **MCP tool and a CLI command** (so it reaches any MCP client, plus fx and
workers through the shell), then as **guard coverage** (Claude/Codex hook, opencode plugin), then as
**instructions** (AGENTS.md block, worker prompt). None of the items depends on one client.

## The pieces

### P1. `show` cheaper than `sed` (all agents) — built

As built: `SHOW_MAX_LINES` 120 (`src/watch/show.ts`); `range`, `around`, `full` on the MCP tool and
`--range`, `--around`, `--full` on the CLI; partial views are not recorded in the ledger.

- Budget per handle: a symbol over ~80 lines comes back as its head, its tail and its nested
  symbols as one-line handles (`@x fn inner(…) … 40 lines`), not the whole body. `show @x full=true`
  opts out.
- `show @x lines=40-80` (relative to the symbol) and `show @x around="text"` (±N lines around a
  match) for the ranged-read case, which is the most common one: 501 of 580 code reads were ranged.
- Each hit carries its file line range, so a client that must `Read` before `Edit` can do a ranged
  Read of exactly that span (see P5).
- Target: `show` p50 below the 613 tok of the `sed -n` it replaces. `sgx improve` reports both.

### P2. `search`: text search that returns handles (all agents) — built

As built: `src/index/grep.ts`, MCP `search` and `sgx search`; smart case, `/regex/`, paths, a limit
of 40 hits and 4 lines per symbol. The guard, the MCP instructions, the `AGENTS.md` block and the
harness worker prompt all name it.

The guard denies `grep "some error text"`, but `find` only matches symbol names. Agents grep for
strings: error messages, config keys, doc phrases.

- `search <text|/regex/> [paths]` over indexed code **and docs**, with hits grouped by enclosing
  symbol or Markdown section: `@h fn name  file:line  ▸ matching line`. The output is capped by a
  token budget, and it gives counts and handles rather than raw context lines.
- The guard's search deny then points at `search`, which answers the same question, rather than at
  `find`, which often can't.

### P3. Handle-addressed edits (all agents; the largest output-token saving) — built

As built: `src/watch/edit.ts`, MCP `edit` (~100 tok of schema a session) and `sgx edit`. The
staleness check re-indexes the file first and compares the symbol's body hash with what the index
held; a refusal writes nothing. `sgx improve`'s budget prints `edit output p50` by way of writing
(`sgx edit`, shell edit, Edit tool, Write) — at build time: shell edit ~426, Edit tool ~191,
Write ~1.6k tok, and no `sgx edit` yet. The next sessions' `sgx edit` p50 is the measure.

- `edit {handle, old, new}`: `old` only has to be unique *within the symbol or section*, so it can
  be a few words instead of the several lines needed to be unique in the file. `edit {handle, body}` replaces a
  whole symbol. The handle's epoch is checked, so an edit against a stale view is refused, not
  misapplied.
- MCP tool plus `sgx edit` on the CLI, so fx and workers get it through the shell. After writing it
  runs the same `check` the post-edit hook runs.
- **Decided (2026-09-20): on by default everywhere**, off with `SGX_EDIT=0`. It skips the client's
  diff view, but 280 of ~340 edits in the history already did (heredoc scripts through Bash), and an
  MCP tool still goes through each client's permission mode. In exchange it must: return a short
  diff, refuse a stale handle, run `check` after writing, and write only inside the git worktree.

### P4. Guard Markdown, now that P1 and P2 make it cheap — built

As built, with P5 and P6 (`src/claude/guard.ts`, docs/guard.md). Replaying 20 sessions (86 docs
reads, 73 `Read` calls) through the guard before and after: "shell read: docs & config" went from
4 calls denied (~1.3k tok) to 35 (~29k of its ~51k tok); the rest are short documents or reads
into a pipe, left alone on purpose. "read tool" went from 0 denied and 1 nudged (~4.8k tok) to 1
denied: most `Read` calls in the history were already ranged or short.

- Guard `cat`/`sed -n`/`grep` on indexed Markdown over 200 lines (README is 2,165). Redirect to
  `outline README.md` → `show @section`, or to `search` for a phrase.
- The 63% that go on to edit the doc: `show` gives the section verbatim with its line range, so
  the edit is a ranged Read + Edit, or a P3 `edit`.

### P5. Whole-file `Read`: deny, with a way through — built

- Deny an unranged `Read` of indexed code or docs over 200 lines. The reason includes the outline
  and line ranges, so the next call is a ranged Read. Checked 2026-09-20: a ranged Read satisfies
  Claude Code's read-before-edit rule; opencode 1.18 shows no such rule; Codex edits by `apply_patch`.
- Small today (15k), but it is the path agents take once shell reads are blocked.

### P6. `find -exec` — built

Judge the `-exec` command by its own verb: `-exec grep|cat|head` is a search or read and is guarded.
`-exec rm|sed -i|…` is work and is allowed. A few lines in `pathsOf`.

### P7. Sibling repositories — built

As built: `src/workspace/sibling.ts` (which registered, indexed repository holds a path) and
`src/workspace/reach.ts` (`outline`, `search`, `show` across the boundary, MCP and CLI). The guard
opens the registry only when a path leaves the repository. `sgx improve` raises a `reach` finding
past 5k tok of shell reads in one unregistered repository: here, `../jev-lang` at ~49k.

60k went to `../jev-lang`. `sgx repo add ../jev-lang` already registers a workspace. The guard and
the tools should resolve a path to *its* repository's index through the registry, instead of
treating anything outside the root as "not ours".

### P8. Reach the agents without hooks — built

As built: `src/claude/shims.ts` (`sgx shims`, the hidden `sgx shim`), the harness worker env
(`runWorker` with `root`), and `sgx init --fx` writing the shims and printing the launch line.
Measured: +1 ms pass-through, ~38 ms per guarded call, 0 on the pipe fast path. opencode's store
and fx's session logs are read by `sgx improve`; fx under the harness saves no session, so the
shims' log (`.sgx/shims.jsonl`) is its measure.

- **PATH shims** (fx, harness workers, any shell-driven agent): `sgx shims` writes
  `grep rg cat sed head tail find ls` wrappers into `.sgx/bin`. Each one asks `sgx guard` with its own
  argv and either runs the real binary or prints the redirect and exits 2. The harness puts `.sgx/bin`
  first on its workers' PATH, and `sgx init --fx` prints the same for fx. This is the only enforcement
  that works without client cooperation. It is opt-in and scoped by `SGX_AGENT=1`, so the user's
  own shell and scripts are never affected.
- **Measure everyone**: `sgx improve` reads Claude and Codex transcripts only. Add opencode's
  session store and fx's logs, and split every finding by agent, so a leak on one agent shows up.

### P9. A standing token report — built

As built: `src/improve/budget.ts`; the `budget` block at the top of `sgx improve`, rows per agent.

`sgx improve` adds the sink table above as a `budget` section, per agent: tokens by category,
sgx's p50 against the shell call it replaces (P1's target), and the edit output tokens. This is how
each piece is judged to have worked.

## Order

| Phase | Pieces | Why first |
| --- | --- | --- |
| 1 | P9, P1, P2 | Measure, then make sgx the cheaper answer; without this, enforcement costs tokens |
| 2 | P4, P5, P6 | Widen the guard once the redirects are cheaper |
| 3 | P3 | Largest saving, largest design surface |
| 4 | P7, P8 | Reach: other repos, agents without hooks |

## Done means

Re-run the replay on new sessions and compare per agent:

- code and Markdown reads through the shell: near zero where a guard or shim runs;
- `show` p50 below the `sed -n` it replaced;
- edit output tokens per change down by a third;
- `unguarded` at zero, per agent.

## Phase 5: measured, then closed (2026-09-21)

Headless `claude -p` (haiku), same prompt with and without sgx (project hooks + MCP), read-only tools:

| Task | Without sgx | With sgx |
|---|---|---|
| Trace a hook call to its deny decision | $0.112 · 14 turns · 9 Read | $0.093 · 10 turns · 9 sgx calls |
| Every writer of `tool_calls` | $0.097 · 13 turns · 6 Read | $0.069 · 7 turns · 6 sgx calls |
| Audit `src/harness` error handling | $0.335 · 30 Read + a subagent | $0.133 · 8 sgx calls |

Exploration costs 24–60% less and the agent never fell back to shell reads. The fixed cost is ~3k tok
a session (nine always-loaded tool schemas and the server instructions), so a one-file question
costs slightly more with sgx than without it.

What this phase changed:

- **Ranged reads are capped** (`RANGE_LINES`, 250): a range with no end or over 250 lines of a long
  file is a whole-file read, and is denied like one. The eight biggest ranged reads in a day cost ~30k tok.
- **Twin hooks answer once.** `sgx init` and `sgx init --global` both install hooks, so a repo with
  both ran each hook twice and the repo map (~1.9k tok) reached the agent twice. `claimEvent`
  (`src/claude/hook.ts`) lets the first of a session's identical events answer; the twin stays quiet.
- **`sgx improve` separates attempts from leaks**: a call the guard refused is `guardedCalls`, and a
  short ranged read is not displaced. Before, both counted as leaks.
- **Tests no longer write to the real telemetry.** Module-level `SGX_USAGE=1` and a leaked
  `SGX_SESSION` put 113 fixture failures into `.sgx`, and from there into the learned guidance.
- **`where "callers of X"`** falls back to the question's own identifiers when the phrase names
  nothing; **`impact` and `tests` with no target** mean the working diff, as they do over MCP.
- **Sibling repositories** are guarded once registered (`sgx repo add`, `sgx index --root`).

## Phase 6: per task, both arms, judged (2026-09-21)

`bun run ab` (docs/ab.md): 12 tasks — 4 explore, 3 seeded bugs, 3 edits, 2 multi-file refactors —
on sonnet, once per arm, each in a fresh clone, then scored blind against an answer key. Raw rows
and the table: `docs/ab/2026-09-21.{jsonl,md}`.

| | Plain | sgx |
|---|---|---|
| Cost, 12 tasks | $0.85 | $1.13 (+33%) |
| Mean judge score (0–10) | 9.3 | 9.4 |
| Checks passed (8 bug/edit/refactor) | 8 | 8 |
| Mean tokens a call returned | Read ~885, Grep ~764 | show ~612, search ~493, outline ~997 |

Answers are as good; on short tasks in a small repository they cost more. sgx won one explore
task (-23%) and tied one edit (-2%); it lost the rest by 8–58%, and a mechanical rename by 189%.
Where the money goes:

- **Fixed context, paid on every turn.** Measured exactly with a one-word prompt (`bun run ab
  --fixed`): no MCP and no hooks is 7.3k tok. sgx's MCP server adds 2.1k (3.6k before this phase, with
  every tool loaded), and the SessionStart hook (routing lines, repo map, learned guidance) adds
  3.4k. Across a 10-turn task that is ~55k more cache-read tokens.
- **Two calls where one did.** `search` then `show` is two turns. `Grep -n -C` often answers in one.
  Each call returns less (`show` ~612 tok against `Read` ~885), but on these tasks the plain arm's
  greps were already narrow.
- **Mechanical multi-site edits.** The plain arm renamed a constant with one `sed -i`. The sgx arm
  loaded `edit` through ToolSearch, then made five handle edits: 13 turns against 4.

Phase 5's savings (24–60%) came from wide audits where the plain arm read dozens of files. These
tasks are narrow, so fixed overhead dominates. Next, in order: cut the repo map in the SessionStart
output (the largest fixed item: send it only on `startup`, or at half the budget); tell the agent
that `search` hits carry line numbers, so a ranged `Read` can follow without `show`; say in the
routing text that a mechanical rename across files is a `sed`, not a string of `edit`s.

What this phase changed:

- **Four tools up front, the rest deferred.** `find`, `search`, `outline` and `show` carry
  `anthropic/alwaysLoad`; `sgx init` no longer writes a server-wide `alwaysLoad: true`, which loaded
  all of them and overrode the marks (and removes one that an earlier version wrote). Measured:
  +3.6k → +2.1k tok per session.
- **`tools/list` without schema noise**: no `$schema` and no `execution` on each tool (8.4k → 6.4k
  bytes). MCP server instructions are trimmed to one line per tool.
- **Chunked reads are capped per session** (`SESSION_READ_LINES`, 400). Ranged reads of one long file
  add up; past the cap they are the whole file in pieces, and are denied with its outline.
- **Fixed failures leave the learned guidance.** An error followed by `FIXED_AFTER` (10) clean calls
  of its tool stays in `sgx usage` and is no longer written as "keeps failing".
- **Guard checked on the other agents.** opencode (glm-4.7): shell grep, shell cat and its read tool
  were all denied. fx behind the shims: grep and cat were denied (`SGX_LIVE_FX=1` now asserts the deny,
  not only the call). fx's native `read_file` has no hook, so it is not guarded. Codex could not be
  run live (account usage limit), so its hook payloads (`shell` with an argv array, `exec_command`
  with `cmd`) were replayed through `sgx hook pre-tool` instead: both were denied.

## Phase 7: the three phase-6 fixes, remeasured (2026-09-21)

- **Smaller session-start output.** The map at session start has half the budget of `sgx map`
  (`START_MAP_BUDGET`, 750 est. tok). Under Claude Code the learned guidance is not repeated,
  because the MCP server instructions already carry it. The hook adds 1.8k tok, down from 3.4k.
- **The map is no longer lost to a lock.** When the MCP server indexed the same database while the
  session started (a fresh clone, or the first session after a pull), `indexRepo` threw
  `database is locked`, and the hook printed nothing. Indexing and recall failures are now
  logged, and the map from the last index is printed.
- **Routing text.** `search` hits carry line numbers, often enough for a ranged Read or an Edit
  without a `show`. A mechanical rename across files is one `sed -i` over the files `search`
  lists.

Fixed context with a one-word prompt (`bun run ab --fixed`): 7.2k tok plain, 11.2k with sgx.
That is +4.0k, down from +5.4k.

The sgx arm was rerun on all 12 tasks (`docs/ab/2026-09-21-phase7.{jsonl,md}`). Plain rows were
reused except for `explore-session-start`, whose subject code changed. Clones now drop `docs/ab`,
because saved answers quote the code the tasks ask about.

| | Plain | sgx |
|---|---|---|
| Cost, 12 tasks | $0.83 | $1.05 (+26%, was +33%) |
| Mean judge score | 9.0 | 9.3 |
| Checks passed | 8/8 | 8/8 |
| Rename across files | 4 turns | 6 turns (was 13), +35% (was +189%) |

On narrow tasks in a small repository, sgx still costs more. The ~4k tok of fixed context is
re-read on every turn, and it is most of the gap. Judge scores move ±4 between re-judgings of the
same answer (plain `edit-session-cap`: 9 in phase 6, 5 here), so a one-point difference in means is
noise. Settling quality needs `--repeat 3`.

## Phase 8: fixed context and a judge that repeats (2026-09-21)

- **A checklist judge.** The judge now answers yes or no per key point, plus a count of wrong
  claims, instead of giving a 0–10 grade. Re-judging the same 24 answers 3 times moved no score
  (spread 0.0; before, up to 4 points), so one judge call per pair is enough.
- **The repo map pays for itself.** Running the sgx arm without it (`--env SGX_START_MAP_BUDGET=0`)
  cost more, +35% against +26% with it, because runs took more turns (edit-schema 14 → 20,
  refactor 15 → 20). It stays at 750.
- **Hook output under Claude Code is the map alone.** The routing lines are in the MCP server
  instructions already, which now also carry the deferred-tools hint, and are shorter.
- **Coding agents are not sent tools they never call** (`AGENT_HIDDEN`: `lookup_*`, `flavors`,
  `docs`, `changes`, `git`, `pr`, `note`, at 0–2 calls each in telemetry). Those tools still answer
  when called. With 12 tools listed, four up front and the rest deferred still costs less than
  loading all of them (+1.9k against +2.3k tok).
- **`search` inlines short symbols.** When hits fall in at most two symbols, each one of 40 lines or
  fewer comes back whole: `show` calls fell from 11 to 5 across the 12 tasks.
- **`sgx.json` excludes `docs/ab/**`** from this repository's index. Saved answers quote the code,
  and turned up in every search here.

Fixed context (`--fixed`) is 7.2k tok plain and 10.7k with sgx: +3.5k, against +4.0k in phase 7
and +5.4k in phase 6.

A/B with adaptive repeats (`docs/ab/2026-09-21-phase8.{jsonl,md}`): two runs of both arms on all 12
tasks, and a third on the 3 tasks whose cost ranges overlapped.

| | Plain | sgx |
|---|---|---|
| Cost, 2 runs × 12 tasks + 3 × 3 | $2.09 | $2.44 (+17%) |
| Mean score (checklist) | 9.7 | 9.5 |
| Checks passed (bug, edit, refactor runs) | 17/17 | 17/17 |

sgx cost more on 9 of the 12 tasks in every run, by 4–49%. On the other 3 (explore-guard-read,
explore-always-load, edit-session-cap) the two arms tied over three runs. Quality is equal: the
lower sgx scores are two answers, a rename that left one mention in a task description on
purpose, and an explore answer that missed one key point. By phase: +33%, then +26%, then +15%
(one run) and +17% (repeated).

What is left is structural. Each turn re-reads 3.5k more tokens of context, and narrow tasks in a
small repository give sgx little to save: the plain arm's greps are already narrow here. Phase 5's
wide audits (24–60% cheaper) are where sgx pays. The next measurement is on a large repository, where
a grep returns pages and whole-file reads cost thousands.

## Phase 9: a second repository (2026-09-21)

The same harness on `../shop-mcp`, a Next.js shopping agent with 242 files, running
`scripts/ab-tasks-shop-mcp.ts`: 4 explore, 3 seeded bugs, 3 edits and 2 refactors, with its own
answer keys. Both arms ran twice, with a third run on the 4 tasks whose costs overlapped. Rows are
in `docs/ab/2026-09-21-shop-mcp.{jsonl,md}`.

| | Plain | sgx |
|---|---|---|
| Cost, 28 runs per arm | $3.00 | $3.40 (+13%) |
| Mean score (checklist) | 9.76 | 9.79 |
| Checks passed | 19/19 | 19/19 |

sgx was cheaper on one task (money explore, −37%), tied on device-tokens, and cost more on the
rest: by 5–49%, and by 64% on a rename. The first run found a leak in this phase's own cap. The
per-session read tally counted re-reads of a file the agent had just edited, so a refactor that
moved code out of a 293-line module ran into the cap and spent turns on it: 41–42 turns against
16–27 plain. An edit now starts the file's tally over (`forgetReads`, in the post-edit hook).
Rerun, the two refactors went from +32% to +5% and from +70% to +30%, and Read denials fell to 0.
The rows now record guard denials (`denied`), 7 across the 24 sgx runs after the fix. One answer
key was wrong: it listed importers that use no moved name. It was corrected and both arms
re-judged.

The picture matches this repository. Quality is equal, and sgx costs 13–17% more on narrow tasks
in repositories of a few hundred files. The per-turn fixed context (~3.5k tok) is most of it.
Phase 5's audits, where it cost 24–60% less, remain the case sgx is built for, and neither
repository is large enough to show that across a whole task set.

## Phase 10: transparent mode (2026-09-21)

The phase 6–9 runs showed where the classic mode's extra cost comes from. It is not tool output:
per run, sgx's tools returned 7–12% less than grep and Read. It is context re-read on every turn
(+59–63% cache reads), the ~3.5k tok of schemas, routing text and map, plus ~1.7 turns spent
learning the tools. Transparent mode (docs/transparent.md) removes both. The agent is told
nothing, and sgx answers under its own calls: Claude Code's PreToolUse `updatedInput` rewrites a
Bash grep into `sgx search` before it runs, and a content-mode Grep is answered inside its denial.
It adds no fixed context: 7,174 tok with a one-word prompt, the same as plain.

| Cost against plain | sgx narrow | shop-mcp narrow | wide (4 tasks) |
|---|---|---|---|
| Classic | +17% | +13% | −11% |
| Transparent, every search | +16% | +3% | — |
| Transparent, searches over 40 hits | +1% | −5% | +10% |

- **Rewriting every search cost turns.** sgx's grouped, capped output hid hits the agent needed
  for mechanical edits, so it read the files: a rename took 19 turns against 5. Now only searches
  with more than 40 hits are replaced.
- **Transparent mode with the threshold is neutral on narrow tasks:** +1% and −5%, with quality
  equal and all checks passing.
- **Classic is the only mode that wins wide tasks** (−11%), because an agent that knows `show`
  stops reading whole files: 2 Reads against 53. Transparent cannot get that.

The wide set (`scripts/ab-tasks-wide.ts`) is new: four repository-wide questions (environment
variables, openGraph callers, the .sgx layout, child processes), with keys computed from the
source. Classic sgx won three of the four. That confirms phase 5's claim on sonnet with repeats,
at a smaller margin: −11%, against 24–60% on haiku with one run each.

Classic stays the default. `--transparent` (Claude Code, opencode, fx) is for sessions of small
edits, where it costs what plain does. What is still unmeasured: transparent hooks with the MCP
tools but no map, which is whether wide-task savings can be had without the fixed context.

## Phase 11: auto mode, the default (2026-09-21)

Phase 10 left two modes, each right for half the work: transparent for narrow tasks, classic for
wide ones. Auto mode chooses per session. It starts transparent and adds nothing. It turns wide
when the prompt asks about the whole repository, or after 5 files read or 5 searches. A wide
session gets one ~150-tok note naming `sgx search`, `sgx outline` and `sgx show` as shell
commands, and the classic read rule (docs/transparent.md, "Auto mode").

| Cost against plain | sgx narrow | shop-mcp narrow | wide |
|---|---|---|---|
| Classic (phase 9 default) | +17% | +13% | −11% |
| Auto | **−4%** | **−7%** | **−25%** |

Rows are in `docs/ab/2026-09-21-{auto,shop-mcp-auto,wide-auto}.jsonl`. Plain rows were reused
from phase 10: the same tasks at the same commit for shop-mcp, and a commit whose differences
touch none of the tasks' subject code for sgx. Quality was equal or higher, and all checks passed.
For the first time sgx costs less than plain Claude Code on every task set measured. The fixed
context that made up most of the old gap is gone, and the wide-task savings no longer need the
MCP tools: a note that names sgx's shell commands, given when the work turns wide, was enough.

`sgx init --claude` and `sgx init --global` now install auto mode, removing sgx's MCP entry unless
fx relies on it; `--classic` restores the old wiring.
