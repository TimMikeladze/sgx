# The fx harness: trust, mutation, context, retries, tasks

The build document for the six items in `docs/handoff-fx-harness.md` §Sequencing. Read that first
for why; this says what was measured and what is built.

## 0. The trust question, answered

Measured against fx 0.0.10 on 2026-09-20, not reasoned about:

```
$ fx mcp trust approve sgx                      # cwd = /Users/tim/workspace/sgx
Approved project MCP server 'sgx' for /Users/tim/workspace/sgx.
$ cat ~/.fx/settings.json
{"workspaces":{"/Users/tim/workspace/sgx":{"enabledMcpjsonServers":["sgx"]}}}
$ cd <a worktree of that repo> && fx mcp list
  sgx source=workspace scope=workspace … admission=pending
```

**fx's trust decision is keyed by absolute workspace path, and it does not carry to a worktree.**
Three further facts fell out of the same fifteen minutes:

1. **A profile-scope server needs no trust at all, anywhere.** With the same server in
   `~/.fx/mcp.json` — which is what `sgx init --global` writes — `fx mcp list` reports
   `source=profile scope=profile` with *no* `admission` line, in the repository and in a worktree
   alike. `sgx init --global` is therefore the recommended wiring for anyone running `sgx loop`.
2. **Per-worktree approval is one cheap command.** `fx mcp trust approve sgx`, run with the
   worktree as cwd, writes a second `workspaces` entry and flips it to `admission=approved`. It is
   idempotent, so the loop runs it before every fx worker rather than asking anyone.
3. **A worktree has no `.sgx/`** (it is gitignored, so the checkout does not carry one), and it
   does not need one: sgx indexes the worktree from scratch on the first call, measured at **0.64 s
   wall** for this repository (374 files), and **handles are stable across that index** —
   `@5dkqm` names `packContext` in both. A handle written into the brief resolves in the worktree.

So the premise holds. The loop does (1) by documentation and (2) by code: `ensureFxTrust()` in
`src/loop/worker.ts` runs the approve before an fx worker starts, best-effort and silent.

## 1. `mutated` (jev's workspace rule)

jev sets `mutated: true` on a `ProviderError` when the run may have edited files before it failed —
fx sets it on every timeout and protocol error. jev's own spine already refuses to fall back to a
second provider after that (`run.mjs`: `retryable && !mutated && mode !== 'workspace'`). The loop's
retry is a second fallback of the same kind and was ignoring it.

Now: a mutated failure **ends the loop**. No further attempt, no tier climb. Because "may have
edited" is exactly the case where you want to see what it did, the partial work is committed to the
branch as `wip:` and the branch is **kept**, with the reason saying so. A non-mutated provider
failure is an ordinary failed attempt and may retry.

## 2. `sgx loop doctor`

`discoverProviders` rendered, plus the spend the loop actually recorded.

- **Providers**: id, status (`ready` / `logged-out` / `missing`), version, billing mode, detail.
- **Spend**: three buckets, never merged, from `.sgx/work.jsonl` (one line per worker run) —
  `reported-usd` summed, `subscription` counted, `unreported` counted. **fx reports no price and
  none is invented for it**: its runs land in `subscription` or `unreported` by what its own
  `fx status --json` says.

## 3. The brief is `packContext`

`briefFor()` concatenated the symptom, the symbol's source, a callers line and the test list —
unbudgeted, and identical on every attempt. It now carries `packContext(graph, task, { budget,
ledger, seeds: [handle] })`:

- **budgeted** — `BRIEF_BUDGET` estimated tokens, and the packer never exceeds it;
- **ranked** — personalized PageRank from the target handle, so the callers that matter arrive with
  the target rather than as a count;
- **deduped across attempts** — one `SessionLedger` lives for the whole `fix()` run, so attempt
  three gets `@k3f9a answer ≡ unchanged since sent (epoch 38)` instead of a body the worker holds.

The pack is built from the *repository's* index, not the worktree's: paths are identical, and the
worktree's edits are the worker's own, which it does not need sent back to it.

## 4. The retry is a hunt

A failed attempt used to append the test output to the next brief. It now feeds that output back
through `hunt()` as a symptom — the failing case name is quoted in it, so `knownFailing()` consumes
it for free — and the next brief carries **ranked suspects plus the tests that cover them**:

```
## The last attempt failed
…
## Where the failure points now
  62%  normalize          src/loop/bisect.ts:71
  21%  update             src/loop/bisect.ts:96
  covering tests: src/loop/bisect.test.ts::normalize sums to 1
```

The hunt runs `dryRun` with no runner: it ranks, it does not spend the loop's probe budget on tests
the loop is about to run itself. It costs one judge request per retry, counted in `requests`.

The honest dependency: **the retry is only as good as the hunt.** `scripts/bench-hunt.ts` is the
number that says so, and it is run before and after any change to localization.

## 5. `sgx loop tasks`

N tasks, a worktree each, overlap decided by the graph rather than by a policy question.

- Each task is located (a `--target`-style ref, or a hunt) and gets a **footprint**: its target's
  file, the tests that cover it, and `impact() ∩ cochangeOf()` — the dependants that history says
  change *with* it.
- The intersection is the whole point, and it was measured rather than assumed. `impact()` alone, at
  depth 3, gives 23–33 file footprints in this repository and declares **every** pair of tasks a
  conflict; intersected with co-change it gives 6, and `margin`/`normalize` (both in `bisect.ts`)
  serialize while `fmtTokens` runs beside them. A caller never once edited in the same commit as the
  target is not a conflict risk; one that always is, is exactly where two workers would collide.
- Two tasks **overlap** when their footprints intersect. That is a fact, not a judgement.
- Non-overlapping tasks run **in parallel**, capped at `maxParallel` (2 — fx's own limit); a set of
  mutually overlapping tasks runs **in sequence**, in the order given, so the second sees the
  first's commit.
- Each accepted task is **one commit on its own branch**, exactly as single-task `sgx loop` does.
  Nothing is merged.

Input is one task per line on stdin or in a file: `<symptom>` or `<ref> :: <symptom>`.

## What this does not do

No merge. No multi-repo. The overlap test is file-level, which is coarser than symbol-level and
deliberately so: two tasks in one file are serialized even when they touch different functions,
because the worker may reformat around what it edits.

## 6. What the first live run found

Running it against fx, rather than reasoning about it, found three things no reading would have.

1. **An untracked `.mcp.json` never reaches the worktree.** `sgx init` writes it and repositories
   commonly gitignore it, so a checkout of HEAD has no server entry at all — trust is not even the
   question, there is nothing to trust. `seedAgentFiles()` copies `.mcp.json` and `AGENTS.md` in for
   the run and deletes them before anything is staged, so the branch carries the fix and nothing
   else. (Confirmed from fx's own mouth: `fx ask: skipped unapproved project MCP servers: sgx`.)
2. **fx can disable a workspace but cannot forget one.** `trust reject` writes
   `disabledMcpjsonServers`, and `trust reset` forgets every workspace there is, so a loop that
   approves a fresh temporary directory per run grows `~/.fx/settings.json` without bound.
   `forgetFxTrust()` removes exactly the entry the loop added, and only when that entry says
   nothing but "sgx is allowed here".
3. **A provider failure poisoned its attempt for good.** The idempotency claim exists so a frontier
   model is never paid twice for one edit, but jev's journal keeps an *errored* step as a finished
   one, so the next run of that attempt was handed the error as a `duplicate` and never ran. A
   provider that was logged out once made that attempt permanently unrunnable. A failure that
   cannot have edited anything now releases its claim; a `mutated` one keeps it, because that claim
   is the record that something may have been paid for.

**Verified live.** A claude worker fixed a seeded `slug()` defect through the whole path — routed
`light`, brief packed to the budget, tests run by the loop, accepted, one commit on
`sgx/fix-muahpozh-fyve` touching one file, `$0.0421` recorded in `.sgx/work.jsonl` and reported by
`sgx loop doctor` in the reported-USD bucket. The fx path is wired and reached: trust was granted to
the worktree and taken back afterwards, and the `mutated` rule fired correctly on fx's failure. What
is **not** verified is an fx worker completing, because fx here authenticates through
`VERCEL_OIDC_TOKEN` and that token is expired — `fx status --json` says
`auth_failure: {source: VERCEL_OIDC_TOKEN, reason: http_unauthorized, http_status: 401}`. A fresh
`vercel env pull` (or `fx login`) is all that stands in the way.
