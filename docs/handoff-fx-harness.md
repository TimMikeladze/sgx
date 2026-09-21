# Handoff: sgx as an fx-powered harness

> **Done.** Everything below was built; `docs/fx-harness.md` is the build document and
> `docs/jev-harness.md` §15 records what running it changed. The trust question — the one thing
> that gated the rest — is answered in §0 there: **fx keys trust by absolute workspace path and it
> does not carry to a worktree**, so the loop approves the worktree before an fx worker starts, and
> a profile-scope install (`sgx init --global`) needs no trust at all. This document is kept as the
> record of what was asked for.

Written after `89760fd`, which shipped `sgx hunt`, `sgx hunt --since` and `sgx loop`
(`docs/jev-harness.md` §11–§14). This document answers the fx proposal's open questions against the
code, says what of it is already built, and hands the rest over.

## The verdict on the proposal

It is right about the shape — **do not build a provider layer; fx is already a jev provider, and the
harness is `sgx loop` with fx as the worker.** That is what `src/loop/worker.ts` does. Two of its
four "new to write" files exist, one is folded into `fix.ts`, and one is not built. Its two *novel*
ideas are both unbuilt, and they are the interesting work left.

| proposal | status |
| --- | --- |
| `src/loop/work.ts` — one task through `providerRequest` → `runProviderRequest` | **built** as `src/loop/worker.ts` |
| `policies/route.ts` — tier from `impact()`, not from a model guessing scope | **built**, with `callerCount`/`callerFiles`/tests/drift/risk as facts |
| `src/loop/verify.ts` — orchestrator runs the checks, never the self-report | **built**, inside `fix.ts` (`runTests` + `check` drift delta) |
| `src/loop/tasks.ts` — task graph, worktree per task, merge one at a time | **built** — `sgx loop tasks`, a worktree each, one commit per accepted task |
| overlap by `impact()` ∩ `cochangeOf()` rather than a policy question | **built** — and the intersection matters: `impact()` alone declares every pair a conflict |
| `dispatch` + `journal-db` "untouched so far" | **now used** — probes and workers are declared actions with claims, budgets and `.sgx/journal.db` |
| reuse `.jev/providers.json` | **done** — `loadProviderConfig({ role: "worker" })` |
| `packContext` for the brief, deduped across attempts by the ledger | **built** — one `SessionLedger` per run, and `code: true` so prose does not evict the function |
| retry is a `hunt`, not a re-prompt | **built** — the failing test goes back through `hunt`; the brief carries ranked suspects |
| `sgx loop doctor` from `discoverProviders` | **built** — plus spend from `.sgx/work.jsonl`, in three buckets never summed |

One deliberate divergence: the proposal says to generalize `sgx-verdict` rather than write a second
policy. `sgx-finish` is separate because it reads different facts (tests, drift delta, files
changed, worker status) from different questions. Merging them would mean one policy with two
disjoint halves. Revisit if a third consumer appears.

## What the fx adapter actually does

Read from `packages/jevlang/src/provider/providers/fx.mjs` (206 lines), not assumed:

```
fx --no-additional-dirs [--add-dir <path>…] ask --json --no-save --no-color --auto
   [--system <text>] [--image <path>…]
```

- Prompt on **stdin**, `cwd` is `request.directory`, model through the `FX_MODEL` env var.
- **Workspace mode only.** Any other mode is a configuration error.
- **Permissions must be exactly `read`, `write`, `shell`** — fx grants all three or none. `worker.ts`
  already asks for exactly those.
- **No effort selection.** `target.effectiveEffort` set → `fx v0.0.10 does not support exact effort
  selection`. This was a live bug in what shipped: the tier→effort map sent one to every provider.
  Fixed by `NO_EFFORT` in `worker.ts`; a tier reaches fx as the tier alone and the model is the only
  dial.
- **No per-run disallowed prefixes.** A non-empty `metadata.disallowed` is refused. Do not add one.
- **Structured output works.** The schema is injected as `<jev-system-instructions>` and the final
  output must be one JSON value matching it — `WORK_SCHEMA` is already in that shape, and `changed`
  is read off the output exactly as the adapter expects.
- **`mutated: true`** rides on timeout and protocol errors: the run may have edited files before it
  failed. The loop now refuses to retry after it — jev's rule, and the one thing a multi-provider
  harness gets wrong — and keeps the branch with a `wip:` commit so the partial edit can be read.
- Discovery needs **fx ≥ 0.0.10**, `fx status --json` and `fx models --json`; billing is
  `subscription` only for codex/grok subscription auth, `unreported` otherwise. `maxParallel` is 2.

**Answer to the proposal's question: `work.ts` is thin.** No shim. The two deltas were effort (fixed)
and `mutated` (carried, not yet acted on).

## The blocker nobody has hit yet

`sgx init --fx` writes `.mcp.json` into **the workspace root** (`docs/fx.md`), and fx marks every
workspace MCP server `pending` until it is trusted once (`fx mcp trust`, `/mcp`, or
`enabledMcpjsonServers` in `~/.fx/settings.json`).

A worker runs in `git worktree` — **a different directory**, with its own `.mcp.json` copied from the
commit. Whether fx's trust decision is keyed by path (likely) decides whether the worker gets sgx's
tools at all. If it does not, the premise fails quietly: an fx worker that greps wastes the entire
point of handing it a repository sgx has already indexed.

**Checked.** Trust is keyed by absolute path and does **not** carry to a worktree; see
`docs/fx-harness.md` §0 for the transcript, and `ensureFxTrust()` in `src/loop/worker.ts` for what
the loop does about it. The commands that answered it:

```sh
sgx init --fx && fx mcp trust        # in the repo
git worktree add -b probe /tmp/w HEAD && cd /tmp/w && fx mcp list   # trusted here too?
```

If trust does not carry, the options are: trust once per worktree before the worker starts (an extra
command in `fix.ts`), reuse one long-lived worktree instead of one per attempt, or hand the worker
`sgx` as a shell command rather than as MCP — `AGENTS.md` in the worktree telling it to run
`sgx where`/`sgx show`, which works with no trust at all because fx already has shell permission.

## The two pieces worth building

Everything else on the list is plumbing. These two are why the pairing is interesting.

**1. The brief is `packContext`, not a hand-rolled string.** `briefFor()` today concatenates the
symptom, the symbol's source, the callers line and the test list. It should be
`packContext(graph, task, { budget, ledger, seeds: [handle] })`: budgeted, ranked, and — the part
that matters — **deduped across attempts through `SessionLedger`**, so attempt three does not resend
bodies the worker already holds. `src/context/pack.ts` and `src/watch/ledger.ts` already do this for
agents; the harness is the one caller that would benefit most and is not using it.

**2. The retry is a hunt.** Today a failed attempt puts the test output into the next brief. It
should put a *ranked suspect list* there: the failing test is a symptom, `hunt` already turns a
symptom into candidates plus the minimal covering tests, and the quoted failing case is exactly the
evidence `knownFailing()` consumes for free. A harness whose failure analysis is a bisect rather
than "try again, here is the error" is the thing nothing in `jev-ship` does — and it needs no new
machinery, only wiring `fix.ts`'s retry path into `hunt()` with the failure as the symptom.

Note the honest dependency the proposal names and is right about: **the retry is only as good as the
hunt.** The hunt now narrows properly (case-level probes, 5/6 on the benchmark) and its rates are
measured rather than guessed, so that precondition is met.

## Sequencing

1. **Trust check** above. Fifteen minutes, gates the rest.
2. `mutated` honored in `fix.ts`: a mutated failure ends the attempt, never retries elsewhere.
3. `sgx loop doctor` — `discoverProviders` rendered: which providers are ready, which are logged
   out, what fx's version and billing are. Cheap, and it is the first thing anyone asks.
4. The `packContext` brief with ledger dedup.
5. The hunt-powered retry.
6. Only then `tasks.ts`: many tasks, a worktree each, overlap by `impact()` intersection, one commit
   per accepted task. That is where the proposal's milestone lives — *one brief, N tasks, one commit
   per accepted task, every decision traced and replayable*.

## What to read first

- `docs/jev-harness.md` §11–§14 — what was built and what running it changed about the proposal.
- `src/loop/fix.ts` — the loop; `worker.ts` — the provider call; `dispatch.ts` — the guards.
- `src/loop/policies/` — five policies, each with example cases that run offline in `bun test`.
- `scripts/bench-hunt.ts` — six seeded regressions, three arms; run it before and after any change
  to localization, because it is the only number that says whether the retry got better.
