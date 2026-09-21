# A jev-steered harness loop on sgx

Status: **built** — M0 through M4. `sgx hunt` ships with case-level probes, recorded hunts, measured
probe rates and threshold tuning; `sgx hunt --since` bisects history; `sgx loop` takes a symptom to
a verified fix on its own branch. §11–§14 record what the build changed about the proposal below.

## Summary

Build a harness whose **control flow is policy, not prompting**: every decision the loop
makes — which code explains this failure, where to split the search, how much model to
spend, whether the work is done — is a typed JevLang policy evaluated through
`jevlang` (TypeScript, no Racket at run time), fed facts the sgx graph already holds
exactly.

Two commands, in this order:

1. `sgx hunt <symptom>` — fault localization: sgx proposes the candidate set, jev ranks it,
   a deterministic bisect narrows it, probes confirm it. No edits.
2. `sgx loop <brief>` — the `jev-ship` loop (plan → route → work → verify → review → finish),
   rebuilt on sgx facts, with agents run through jev's existing provider spine.

The thesis in one line: **jev-ship asks a model several questions that sgx can answer
exactly, and a frontier agent burns a whole turn on decisions that cost one System One call.**
Closing both gaps is the gain.

## 1. What `../jev-lang` is

A Racket language (`#lang jev`) plus a runtime for *validated decision policies*. The shape:

```text
evidence → model judgment → checked policy → guarded action → outcome
```

A policy declares typed questions — `choice` (pick one, with a probability distribution),
`score` (ordered levels), `noul` (yes/no with a confidence), families of either — plus
confidence **gates**, a pure `route`, and inline `example` cases. All questions for one
subject go out as **one structured request**; the answers feed one pure decision function;
the dispatcher applies the operational safeguards (guards, confirmation, permissions,
budgets, cooldowns, idempotency claims, journals, rollback, schedules).

The repo is a monorepo: `jev-provider` (discovery, deterministic routing, exact model and
effort, accounting), `jev-lang` (the language, MCP, webhooks, SGX-backed code lookup),
`jev-taste` (design comparison and preference learning), `jev-ship` (the agentic harness),
`jev-port` (verified ports with recorded behavior as the oracle), and — the part this
proposal builds on — **`packages/jevlang`, the portable engine in TypeScript**.

### The TypeScript implementation, concretely

`jevlang`, ~6.8k lines of `.mjs` with `.d.ts` beside it, Node ≥ 22.13, **zero runtime
dependencies**, no Racket, no SaaS account required for validation, decisions, or replay.
Subpath exports: `.`, `./provider`, `./dispatch`, `./journal`, `./journal-db`, `./handlers`,
`./loop`, `./session`, `./mcp`, `./mcp-client`, `./gate`, `./explain`, `./webhooks`,
`./harvest`, `./wiring`, `./serve`.

What it gives a TypeScript harness, without us writing any of it:

| Piece | What we get |
| --- | --- |
| `definePolicy` / `compile` | Typed policy construction. `department.is('billling')` is a **compile error**; the shared validator rejects it in JSON too, before any model call. |
| Questions | `choice`, `score`, `noul`, `noulEach`, `scoreEach`, `rawQuestion` — with code names separate from wire keys, both checked. |
| Gates | `gate(q, 0.8, escalate(...))`, `band(...)`, on-read gates — the confidence floor is declarative. |
| `policy.decide(answers)` | Pure, synchronous, offline. Returns a `Decision` plus the `Reading`s that produced it. |
| `evaluate.mjs` | The TypeSafe System One call with retry policy, status classification, provenance, and version-3 fixture recording. |
| `src/provider/**` | Layered config, discovery, deterministic resolution with routes and explicit fallback, exact effort (sent or rejected, never silently lowered), bounded process lifetimes — and CLI adapters for **claude**, **codex** and **fx**. |
| `dispatch.mjs` | `Outcome` statuses (`ran`, `declined`, `guard-failed`, `cooldown`, `over-budget`, `duplicate`, `uncertain`, `scheduled`, `rolled-back`, …), budgets with windows, `actHandler` idempotency keys, plan rollback. |
| `loop.mjs` | An event loop with per-key serialization, debounce, staleness (`maxAge`), bounded workers, and `onOutcome`. Sources: timer, iterable, lines. |
| `monitor.mjs` | `summarize()` (escalation rate, clause share, confidence histograms), `calibrate()` (reliability table, ECE, Brier, honest `enough_labels: false` below 200). |
| `fixtures.mjs` | Record and replay. A fixture is verified against rebuilt questions or a recorded hash, and says which check ran — never "verified on trust". |
| `batch` / `pipeline` | Rate-aware concurrent evaluation; multi-stage policies handing off with `next`. |

It is differential-tested against the Racket implementation as an oracle over shared data
(17 oracle suites: dispatch scenarios, journal ops, routing scenarios, CLI adapter command
lines, MCP sessions, calibration cases). Nothing in that suite touches the network.

**Caveat:** `jevlang` is `0.1.0-dev.1` and its own README calls it active implementation,
not a finished replacement; `COMPATIBILITY.md` lists the remaining contract. We pin it and
track the gaps (§8).

### What it gains us over prompting

1. **A decision costs one round trip, not a turn.** All questions about one subject ride in
   one request — sgx's own `JevJudge` measures ~250 ms per symbol for concept + api + risk
   together. A frontier agent deciding the same thing spends a full turn with tool calls.
2. **Answers are distributions, not prose.** `choice` returns probabilities over the options;
   that is what makes ranking and bisect possible at all (§5), and what a gate reads.
3. **Decisions are testable.** `example` cases are unit tests of the routing logic with the
   model stubbed out. Policy changes are reviewable diffs, not prompt edits with unknown blast
   radius.
4. **Decisions are replayable.** Fixture replay reproduces a run's decisions offline and
   reports drift when a policy changes.
5. **Low confidence is a first-class outcome.** `escalate-below` means "the loop does not
   guess": it climbs a tier, or asks a person, and records why.
6. **The exact stays exact.** Search, graph traversal, budgets, permissions and side effects
   stay in ordinary code. The model is asked only where meaning has to be interpreted. This is
   exactly the split sgx already makes between its graph and its semantic layer.

## 2. What sgx brings that jev-ship currently guesses

`jev-ship` already reaches for sgx — via a Racket subprocess (`packages/jev-lang/private/code/`,
a `sgx` process plus a TypeSafe concept-selection policy). But its own policies still ask a
model things the graph knows:

| jev-ship asks the model | sgx answers exactly |
| --- | --- |
| `ship-overlap`: *"would these two tasks edit the same files?"* | `impact()` on each task's seeds → intersect caller/file sets; `cochangeOf()` adds historical co-editing with support counts. |
| `ship-route`: *"how much of the codebase does this touch — one file, several, cross-cutting?"* | `impact()` gives `callerCount`, `callerFiles`, depth-weighted confidence; `packContext()` gives how much of the budget the task's real neighbourhood consumes. |
| `ship-route`: *"could a mistake here lose data or weaken security?"* (pure guess) | The semantic layer already scores `risk` and `api` per symbol during `enrich`, with the provider's own confidence. |
| `ship-finish`: *"does the summary say work was left undone?"* (reads the worker's prose) | `check()` returns contract drift against HEAD — `removed-export`, `signature-changed`, `cycle`, `stale-doc`, `untested`, `dead-export` — and `testFilesFor()` names the tests that had to run. |

And the retrieval side, from this repository's own telemetry over 10 sessions:
196 whole-file reads cost ~152k tokens and 145 greps cost ~37k tokens, for answers
`show` / `outline` / `where` / `find` give for a fraction of that. A harness that calls sgx
**in process** (`openGraph()` → SQLite) pays neither the tokens nor a subprocess.

sgx also already holds the two things a harness needs and normally has to invent:

- **A session ledger** (`SessionLedger`, `dedupeBody`) — a body the agent already holds at the
  same hash prints as a one-line reference, and a changed one is marked. Free context
  deduplication across loop iterations.
- **Usage telemetry** (`UsageRecorder`, `usageSummary`, `improve`) — every tool call, its
  arguments, duration, tokens and outcome. That is the label supply for `calibrate()` (§7).

## 3. The proposal

```
src/loop/                     the harness (no other sgx module imports it)
  policies/                   one .ts module per policy, definePolicy + examples
    locate.ts                 which candidate explains the symptom
    probe.ts                  is this probe discriminating and safe to run
    route.ts                  tier, effort and provider for a unit of work
    finish.ts                 accept, retry, escalate, ask, give up
  facts.ts                    graph → policy facts (exact; no model)
  hunt.ts                     candidate set, priors, bisect, probes
  work.ts                     worker dispatch through jevlang/provider
  session.ts                  the jevlang/loop wiring, journal, budgets
  cli.ts                      sgx hunt / sgx loop
```

Rules for the boundary:

- **Facts before questions.** `facts.ts` answers everything the graph can answer. A policy
  question exists only where no exact answer does. Every fact carries its provenance
  (`handle`, `epoch`) so a decision trace can be re-derived.
- **One place per policy.** Policies are ported from the Racket originals with the existing
  fixtures as the oracle — the method `packages/jevlang` already used — never re-invented. Where a
  ported policy loses a question to a fact, that is recorded in the policy's header comment.
- **No sgx module depends on `src/loop/`.** It can be extracted to its own package the day it
  earns one.
- **Offline is a supported mode.** Without a TypeSafe key, policies take their facts-only path
  and record why, exactly as `jev-ship` does. Fixture replay reproduces a past hunt with no
  network at all.

## 4. `sgx hunt` — the loop

```text
symptom ─▶ SEED      failing test, stack frame, diff, or prose
        ─▶ CANDIDATES sgx: impact(diff) ∪ resolveTargets(frames) ∪ churn ∪ cochange ∪ check findings
        ─▶ PRIOR      jev: one batched request scores every candidate
        ─▶ SPLIT      exact: pick the probe with the highest expected information gain
        ─▶ PROBE      run it (a test from testFilesFor, an assertion, a commit checkout)
        ─▶ UPDATE     posterior; repeat until a gate is satisfied or the round cap is hit
        ─▶ REPORT     the culprit with its trace, or an escalation with a packed context
```

Worked shape of the seed step, all of it already in sgx:

```ts
const targets = await diffTargets(graph);            // or resolveTargets(graph, frames)
const blast   = impact(graph, targets);              // callers, tests, cochange, documents
const drift   = await check(graph, { focus: paths });// contract drift against HEAD
const pack    = packContext(graph, symptom, { budget: 4000, workingSet: true, ledger });
```

`blast.tests` is what makes the probe step cheap: sgx names the minimal test files that cover
a candidate, so a probe is one test file, not the suite.

## 5. Bisect, precisely

This is the part worth building first, because it is where a probability distribution buys
something a prompt cannot.

**State.** A posterior `p(c)` over candidates `c` (symbols, or commits). The prior comes from
one batched jev request — `scoreEach`/`noulEach` over the candidate list, *"could this symbol
produce this failure?"* — so N candidates cost one round trip, not N.

**Probe choice is arithmetic, not judgment.** Each probe `q` partitions the candidates into
those it would exonerate and those it would implicate. Pick the probe maximizing expected
information gain — in practice, the one splitting probability mass nearest 0.5, tie-broken by
runtime (sgx knows which test file is smaller). The model never chooses the split; it only
supplies the prior and, per `probe.ts`, whether a probe is safe to run unattended.

**Update is Bayes with an explicit false-negative rate.** A test that passes does not zero a
candidate; it multiplies it by the miss rate for that probe kind. That rate starts
conservative and is learned from recorded hunts (§7).

**Gates end it.** `gate(culprit, 0.85, …)` — below the floor after the round cap, `hunt`
escalates: it hands a deep-tier agent the top-k candidates packed by `packContext` with the
probe transcript, rather than pretending to a verdict. Every hunt records its trace as a
fixture, so it replays offline.

**Commit bisect is the same loop over a better range.** Plain `git bisect` is blind: it
searches every commit in the range. sgx's mined history (`listCommits`, `fileOwners`, churn,
co-change) narrows the range first to **commits that touched the candidate files**, jev orders
those by plausibility from the message and diff, and the search runs over that subsequence —
`O(log k)` probes over relevant commits instead of `O(log n)` over all of them, each probe
running only the tests sgx says cover the candidate.

## 6. `sgx loop` — the ship-style harness

Same skeleton as `jev-ship`, three substitutions:

1. **Route facts come from the graph.** `scope` stops being a `choice` the model guesses and
   becomes `callerCount` / `callerFiles` / context-budget share. `risky?` reads the semantic
   layer's stored risk. What remains a question is what genuinely needs interpretation:
   *outward?* (would the worker deploy, publish, spend, message real people) and whether the
   brief is underspecified.
2. **Overlap is computed.** Two tasks serialize when their impact sets or co-change sets
   intersect. jev is asked only when a task's seeds do not resolve to symbols at all.
3. **Finish reads results, not prose.** `passed` comes from the orchestrator running the
   checks; `drift` comes from `sgx check`; the worker's summary stays one input among several,
   which is already `ship-finish`'s stated position — it just gets better facts beside it.

Workers run through `jevlang/provider`: claude and codex CLI adapters exist and are oracle-
tested against the Racket command lines. Isolation stays git worktrees. Budgets, cooldowns and
idempotency come from `jevlang/dispatch`; the journal persists via `journal-db`. The
`jevlang/loop` event loop gives per-key serialization and staleness for free — one key per
task, so a task's events never interleave.

## 7. Calibration, and why this gets better with use

`calibrate()` needs labels. sgx already records outcomes: every hunt ends in a confirmed or
rejected culprit, every loop task ends accepted, retried or given up, and `UsageRecorder`
timestamps all of it. Those are labels for free.

- Each completed hunt appends `(question, answer, confidence, truth)` rows.
- `calibrate()` reports the reliability table, ECE and Brier per question — and honestly says
  `enough_labels: false` below 200, which is the right answer for the first months.
- `summarize()` shows escalation rate and clause share: if 60% of hunts escalate, the prior is
  weak, and that is visible rather than felt.
- Once calibrated, `tune` moves thresholds on evidence. `sgx improve` already writes learned
  rules into this repository's own guidance — policy thresholds are the same mechanism applied
  to decisions.

## 8. Risks and the answers

| Risk | Answer |
| --- | --- |
| `jevlang` is `0.1.0-dev` with a stated compatibility gap | Pin by path (`file:`), vendor if needed, track `COMPATIBILITY.md`. The parts we use (policies, decide, gates, provider, dispatch, journal, loop, fixtures) are the parts listed finished. |
| Uncalibrated confidence early on | Conservative thresholds, so early behavior is "escalate a lot" rather than "be confidently wrong". Round caps everywhere. |
| TypeSafe key required | Facts-only paths and fixture replay work with no key and no network. A hunt with no key still does candidates, blast radius, drift and test selection — it just does not get a prior. |
| Scope creep: sgx is a knowledge graph, not a harness | `src/loop/` is a leaf. Nothing else imports it. Extractable. |
| Duplicating `jev-ship` | `jev-ship` keeps building apps from a brief in Racket; this is repository work in TypeScript on an in-process graph. Shared policies are **ported with the Racket fixtures as the oracle**, one source per policy, differences recorded in the policy header. |
| Bisect on a flaky suite | Flakiness is the false-negative rate, and it is already in the model (§5). Probes that disagree with themselves raise it; `changes`/telemetry give the history to estimate it per test file. |

## 9. Milestones

| # | Deliverable | Done when |
| --- | --- | --- |
| M0 | ✅ `jevlang` wired into sgx; `facts.ts`; policies compile and their `example` cases run under `bun test` | done — 17 policy tests, no network |
| M1 | ✅ `sgx hunt <symptom>` — candidates, prior, bisect, probes, trace, escalation | done — see §11 for what the first live run measured |
| M2 | ✅ `sgx hunt --since <ref>` commit bisect | done — the range is filtered before the search; see §13 |
| M3 | ✅ `sgx loop <symptom>` — locate, route, work in a worktree, verify, finish | done — a real Claude worker fixed a seeded defect end to end; see §14 |
| M4 | ✅ Calibration: `--label`, `--stats` (measured probe rates, reliability), `--tune` | done — 38 labelled hunts, 912 judgements; the guessed rates are gone |

M1 is the one that proves the pairing. It is small, it is self-contained, it touches no files,
and it is measurable against `git bisect` and against an unaided agent on the same regressions.

## 10. Open questions for Tim

1. **Name.** `sgx hunt` / `sgx loop`, or one command with modes?
2. **Home.** Inside sgx (`src/loop/`, in-process graph, which is the whole speed argument), or a
   separate package depending on both? Proposal assumes inside, extractable later.
3. **Provider default for workers.** Reuse `.jev/providers.json` as-is, or an sgx-local config?
   Reusing it means one place to say "plan on Claude, work on Codex".
4. **Does `jev-ship` eventually call this** instead of its Racket SGX subprocess? That would
   collapse two code paths, but it pulls a Node dependency into the Racket harness.

## 11. As built

`sgx hunt` ships. `src/loop/` is a leaf module — nothing else in sgx imports it — and it uses far
more of `jevlang` than the proposal assumed it would.

```
src/loop/bisect.ts           belief, entropy, expected information gain, Bayes update — no model
src/loop/facts.ts            candidates, coverage, drift, churn, clipped source — no model
src/loop/probes.ts           test files split into cases, candidates attributed to a case by refs
src/loop/jev.ts              the jevlang bridge: lazy imports, TypeSafe, routed and recorded askers
src/loop/dispatch.ts         probes as a guarded action: budget, idempotency claim, SQLite journal
src/loop/record.ts           .sgx/hunts.jsonl, labels, measured rates, calibration, threshold tuning
src/loop/policies/locate.ts  sgx-locate: is the symptom usable, which candidates are plausible
src/loop/policies/verdict.ts sgx-verdict: probe again, accept, or hand it over
src/loop/hunt.ts             the loop; runner.ts, render.ts, cli.ts; the MCP tool is in src/mcp/tools.ts
```

### What the build changed about the proposal

Each of these was found by running the thing, not by reading it.

1. **A dirty working tree drowned the signal.** Weighting origin multiplicatively with drift and
   churn let four hundred edited symbols outrank the one the symptom named. The bonuses are now
   bounded below the smallest gap between two origins.
2. **Prose is not a suspect.** Markdown and JSON symbols are dropped before anything is judged, and
   only defect-shaped `check` rules raise a candidate's weight.
3. **The symptom names the failing test, and nothing used it.** A named test file now seeds the code
   *under* it through `tests` edges, and — the single largest accuracy change — a quoted *case* name
   seeds what that one case references, above everything else its file happens to cover.
4. **The evidence the person already gave was being re-derived.** A probe whose case the symptom
   quotes is known to fail. It is applied before any probe is chosen, costs nothing, and is never
   run. This turned the worked example from "review, best guess 29%" into "culprit, 91%".
5. **Whole-file probes cannot separate anything.** Two probes covering thirteen and twelve of the
   same candidates carry no information. Test files are now split into cases by reading them and
   attributing candidates through `refs`; the file survives as a probe only for what no case claims.
6. **Evidence comes before a verdict**, and `margin` — not `top`, which is diluted by candidate
   count — is what a verdict turns on.

### The benchmark

`scripts/bench-hunt.ts`: six one-line regressions in this repository's own source, each breaking a
test that covers it, hunted with the working tree already dirty (~500 changed symbols). Three arms
over the same cases.

| arm | top-1 | top-3 | named right | named wrong | requests | per case |
| --- | --- | --- | --- | --- | --- | --- |
| judged, case probes | 5/6 | 6/6 | 5 | 0 | 2.5 | 0.7 s |
| no judge | 5/6 | 5/6 | 2 | 0 | 0 | 4.4 s |
| judged, file probes | 3/6 | 6/6 | 0 | 0 | 5.0 | 1.9 s |

Read it honestly: **case probes are what let it name anything at all**, the judge is what makes it
cheap, and the graph alone is a surprisingly strong ranker once the quoted case seeds it. The one
case it does not lead on (`chooseProbe`) it escalates rather than mis-names: zero wrong names in
eighteen runs. Six cases is a demo, not a calibration set.

### What it now measures about itself

38 labelled hunts in, `sgx hunt --stats` reports what the guesses were worth:

- **miss 0.70, flake 0.00** over 40 and 32 observations — the proposal's guessed `miss` of 0.15 was
  wrong by more than a factor of four. Referencing a symbol is not exercising its broken path. Those
  measured rates are what the hunt now uses.
- **ECE 0.228, Brier 0.103** over 912 individual judgements: the prior is systematically
  over-confident, which is exactly the thing a threshold should be set against rather than argued
  about.
- `sgx hunt --tune` replays every recorded verdict under a grid of thresholds using jev's own
  decide-time overrides. At 33 replayable hunts it finds no combination better than the current one,
  which is a real answer and not a satisfying one.

## 12. What of jev is actually used

| piece | where |
| --- | --- |
| `definePolicy`, `noul`, `noulEach`, gates, thresholds | both policies, with their `example` cases as tests |
| `clarify` + `defaultMerge` | the vague-symptom path and `sgx hunt --answer` |
| `act` + declared `actions` | running a probe, with its parameters checked |
| `makeDispatcher`, `budget`, `actHandler`, idempotency claims | `dispatch.ts` |
| `dbJournal` over bun:sqlite | `.sgx/journal.db`, shared across processes |
| `stateOptions.redact`, per-field `maxChars` | candidate source and the transcript |
| `cost()` | the price printed before the prior is sent, and `--max-tokens` |
| `runPolicyProvider` and the provider spine | `--provider/--model/--effort`, claude and codex adapters |
| `calibrate()` | `sgx hunt --stats` |
| decide-time `overrides` | `sgx hunt --tune` |

Deliberately not used: `runPipeline`. `locate → verdict` looks like a two-stage pipeline, but the
verdict runs once per probe and consumes the bisect's state rather than the previous stage's
answers, so the hand-wired loop says what happens more plainly than a pipeline would.

Still open: commit bisect (`--since`, M2); the `sgx loop` harness (M3), which is where the provider
spine's worker roles and the dispatcher's rollback would earn their keep; and visual probes, for
which `Probe.kind` and the per-kind rate book already exist but no second kind does.

## 13. M2 as built: the commit bisect

`sgx hunt --since <ref>`, in `src/loop/commits.ts`, `src/loop/blame.ts` and `policies/blame.ts`.

The claim the proposal made holds, and it is the whole feature: **the range is filtered before the
search starts.** The candidate files come from the ordinary fact pass, `git rev-list --first-parent
--reverse <since>..HEAD -- <paths>` gives the commits that touched them in the only order a bisect
may use, and the search runs over that subsequence. On this repository, eight commits narrow to the
two worth testing.

Two decisions worth recording:

- **The bisect is the same code as the symbol bisect.** Probing commit *i* and reproducing the
  failure implicates every commit up to *i* — a prefix, which is a set — so `commitProbes` hands
  `bisect.ts` a covering set per commit and the ordinary Bayes update becomes a bisect over history.
  A uniform prior reproduces classic binary search exactly; the judged prior only moves where the
  first checkout lands, so correctness never depends on it.
- **Commit probes are a second kind of evidence**, and they get their own rates (`miss` 0.05 against
  a test file's measured 0.70): a checkout that reproduces says far more than a test case that
  happens to reference a symbol. This is what `RateBook.byKind` was built for.

Ordering is git's, not the graph's timestamps — a rebase makes author time a lie, and a bisect over
the wrong order finds the wrong commit. A test that did not exist at a commit is *skipped*, never
counted as evidence, and a leader at the oldest end of the range is reported as "the cause may
predate `--since`".

## 14. M3 as built: the fix loop

`sgx loop <symptom>`, in `src/loop/fix.ts`, `src/loop/worker.ts` and the `route`/`finish` policies.

```text
LOCATE  sgx hunt, or --target
ROUTE   sgx-route: a tier from the graph's numbers, or a person
WORK    a worker agent edits in a git worktree, through jev's provider spine
VERIFY  the loop runs the covering tests and re-checks for drift
FINISH  sgx-finish: accept, retry with what failed attached, ask, or give up
```

**Verified live:** a Claude worker fixed a seeded `slug()` defect in a scratch repository — routed
`light`, one attempt, tests run by the loop, accepted, committed on `sgx/fix-…`. Two policy requests
plus the worker call.

What §2 of this proposal argued, made real:

| jev-ship asks a model | sgx-route reads |
| --- | --- |
| how much of the codebase this touches | `impact().callerCount` and `.callerFiles` |
| whether a mistake would be dangerous | the risk the semantic layer already scored |
| whether the work is done | the covering tests the loop ran, and the `check` drift delta |

What remains a question is what no graph can answer: whether the work itself would reach outside the
repository (ship's own comment records why that wording matters — asked whether the worker would
*publish something*, Jev read building a GitHub client as publishing), and whether the brief says
what the code should do instead of what it does now.

Three safety properties, and they are properties of the design rather than of the prompt:

1. **The working tree is never touched.** Work happens in a worktree; the branch is committed only
   on acceptance and merging stays the person's decision. A rejected branch is deleted.
2. **The loop runs the checks.** The worker's summary is one input to `sgx-finish`, beside facts the
   loop measured. A symbol nothing covers is never accepted, because nothing could check it.
3. **A retry carries the failure** into the next brief, and climbs a tier — expensive models are
   used where a cheap one demonstrably failed, not on a guess about difficulty.

Not done, and deliberately: `sgx loop` fixes one located defect. It does not plan a multi-task brief
the way `jev-ship` does, and it is not exposed over MCP — an agent that can call it can already edit
the file, and the schema is paid on every turn.

## 15. M4 as built: the fx harness

`docs/fx-harness.md` is the build document; this records what running it changed about the plan.

**The trust question was the gate, and the answer is that trust does not carry.** fx keys MCP trust
by absolute workspace path (`~/.fx/settings.json` → `workspaces["<path>"].enabledMcpjsonServers`), so
a worktree is a workspace fx has never been told about. Two facts made it a non-problem rather than a
redesign: a profile-scope server (`sgx init --global`, `~/.fx/mcp.json`) reports no `admission` at
all, in the repository and in a worktree alike, and `fx mcp trust approve sgx` with the worktree as
cwd is one idempotent command, which `worker.ts` now runs before an fx worker starts. A worktree
carries no `.sgx/` and does not need one: sgx indexes it in 0.64 s here, and handles are stable
across that index, so a handle in the brief resolves in the worktree.

| built | what it changed |
| --- | --- |
| `mutated` honored in `fix.ts` | a failure that may have edited ends the run; the branch is **kept** with a `wip:` commit, because that is the one failure worth looking at |
| `sgx loop doctor` | `discoverProviders` plus `.sgx/work.jsonl`; three cost buckets that are never added together, and no price invented for fx |
| the brief is `packContext` | budgeted and ranked, and — the part that matters — deduped across attempts by one `SessionLedger` |
| the retry is a hunt | the failing test goes back through `hunt`; the next brief carries ranked suspects and the tests that separate them |
| `sgx loop tasks` | N tasks, a worktree each, overlap from the graph rather than a policy question |

Four things the build found that reading could not:

1. **The packer had to learn what the hunt already knew.** The first brief this repository produced
   was mostly its own Markdown: `README.md`, `docs/improve.md`, three sections of `docs/spec.md`. A
   documentation heading outranks the function being fixed for any task worded in English.
   `packContext` now takes `code: true` — prose and data languages are dropped unless the task named
   one — with the same demotion-not-ban fallback config keys already had. §11's "prose is not a
   suspect" is the same lesson, and the packer is the second place it had to be learned.
2. **`impact()` alone makes every task conflict.** Three tasks on this repository gave 23-, 33- and
   30-file footprints and one serial group. The proposal's `impact() ∩ cochangeOf()` is not a detail
   of the wording: intersected, the footprints are six files and two of the three run in parallel. A
   caller never once edited in the same commit as the target is not a conflict risk.
3. **Parallelism found a real defect immediately.** The branch name was `sgx/fix-${Date.now()}`, and
   two workers starting in the same millisecond collide on `cannot lock ref`. Unique per run now.
4. **Closing a journal is not synchronous.** `dbJournal` builds its schema in a promise it does not
   expose, so closing the database underneath it raises `Cannot use a closed database` from a query
   nobody awaits — which `--dry-run`, the fastest path there is, hit every time. `close()` is async
   and goes through the journal's own.

Three more the first live fx run found, in `docs/fx-harness.md` §6: an untracked `.mcp.json` never
reaches the worktree at all (so the wiring is copied in for the run and removed before staging), fx
can disable a workspace but cannot forget one (so the loop takes its own trust back), and a provider
failure poisoned its idempotency claim for good, because jev's journal keeps an errored step as a
finished one — a failure that cannot have edited anything now releases its claim.

The benchmark is unchanged by all of this — judged 6/6 top-1, 5 named right, 0 named wrong, before
and after — which is what it is for: the retry got a better analysis, and localization did not move.
