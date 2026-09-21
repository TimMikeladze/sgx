# Proposal: spend fewer tokens, on every agent

Status: all four phases built (2026-09-20). Still open: a live fx run behind the shims, which needs `fx login` on the machine running it. Goal: the fewest tokens an agent spends to understand and change this code, in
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
