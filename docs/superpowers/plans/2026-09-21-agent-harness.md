# The agent harness: sgx as the thing that makes Claude faster than Claude

Status: **steps 1 and 4 built (2026-09-22). Step 4's gate not met on any of three task sets; push mode is the default because it is the only sgx wiring that does not lose turns. The turn-count thesis (§1) is not supported by the evidence so far — see the verdict under §4.** Written 2026-09-21 after the second-model work
(`2026-09-21-second-model-proposal.md`) and a look at 5,700 real calls and two
A/B runs. Everything below is a bet with a gate; nothing ships without its A/B
delta.

## 1. The claim

Plain Claude with grep is good. sgx beats it only by removing **turns**, not
tokens: cost is roughly turns × context, and a turn spent discovering structure
(who calls this, which test covers it, what else changes with it) or recovering
from not knowing it is a turn the graph could have prevented. The harness's job
is to feed structure before Claude asks, verify edits before they land, and use
jev to make cheap calibrated decisions where Claude would spend a turn.

### What the evidence says today

- A/B (docs/ab, 2026-09-21): sgx costs 0–17% *more* than plain on sgx's own
  repository, same scores. Wins on refactor tasks (−23%), losses on rename and
  session-start exploration (+38–48%).
- Usage (5,700 calls): `hook` 77%; `outline` + `show` return half of all tokens;
  `impact` 12 calls, `context` 7, `where` 27. Claude uses sgx as grep and cat.
  Graph-native tools go uncalled because they require a decision.
- The concept layer (routing, summaries, proposals) is < 1% of use. Working,
  parked.

### Priors this spec rejects

| Prior | Replaced by |
|---|---|
| Fewer tokens per call wins | Fewer turns per task wins |
| Claude will call good tools | Push structure into the turn Claude is already having |
| Proxy evals (recall, routing hit rate) | sgx-vs-plain on real tasks: turns, wall-clock, first-try pass |
| Benchmark on sgx itself | Benchmark on repositories Claude does not know |
| jev labels symbols | jev decides between turns |

## 2. Metrics and the benchmark (built first; everything else is gated on it)

**Headline metrics, per task, sgx arm vs plain arm:** turns, wall-clock, first-try
pass (tests green without a retry), cost. Score by blind judge as today.

**Task set.** Not sgx. `shop-mcp` and one repository Claude has never seen
(pick a mid-sized OSS TypeScript and a Python repo). Task kinds: edit with
callers, refactor across files, bug with a covering test, rename, "explain how
X works" exploration. 25 tasks minimum, versioned in `docs/ab/tasks/`.

**Every real session becomes a candidate task.** From a session's transcript,
diff and test outcome, `sgx ab harvest` writes a task with an oracle (the diff's
touched symbols and the tests that went green). A person accepts tasks into the
set the way concept proposals are accepted: nothing automatic.

**CI.** Fix the `jevlang` file dependency (publish or vendor) so `bun test`
runs green on main. `bun run ab` runs nightly on the task set and posts the
table to `docs/ab/`.

**Gate for every bet below:** ≥ 15% fewer turns *or* a first-try-pass gain on
its task kind, with no score loss, on the unknown-repository set. Ships behind
a flag; the flag defaults on only after the gate.

### Step 1 as built (2026-09-22)

- CI is green through `end to end`; the `context eval` step still fails its 75% gate, which it
  has since before this work (28/50 on the `self` cases at 1df2edd and at HEAD). Not lowered.
- `scripts/ab-tasks-shop-mcp.ts`: 10 tasks on shop-mcp (4 explore, 3 seeded bugs, 2 edits, 1
  refactor), keys written from the code. `bun run ab --harvest` prints commit-derived candidates.
- **Baseline, shop-mcp, `--sgx-mode auto`, sonnet, one run per arm**
  (`docs/ab/2026-09-22-shop-mcp-auto.md`):

  | Arm | Cost | Turns | Wall-clock | Checks passed | Mean score |
  |---|---|---|---|---|---|
  | plain | $1.51 | 99 | 332 s | 6/6 | 7.9 |
  | sgx (auto) | $1.60 | 102 | 356 s | 6/6 | 7.8 |

  sgx: +7% cost, +3 turns, no score change. **The sgx arm barely used sgx**: in auto mode the
  session-start hook prints nothing by design (docs/transparent.md), one Glob and one Read were
  answered by the guard across ten tasks, and one `sgx outline`/`sgx search` was typed by the
  agent. So this number is the cost of the guard and shims on a repository where they rarely
  fire, not a measurement of the graph — which is exactly the pull problem §4 is about. The
  first real comparison is the §4 arm against this baseline.

## 3. The graph must be right (accuracy)

Every bet reads the graph. A wrong caller costs Claude more turns than no
caller, so accuracy comes before delivery.

### 3.1 Type-accurate resolution for ambiguous edges
- Today: static guesses, up to five candidates at 0.2, jev verdicts on request.
  No language server anywhere in `src/`.
- Build: a resolver pass over **only the edges below confidence 0.9**, asking a
  language server for the definition at the reference's position. TypeScript
  via `tsserver` (already a dev dependency), Python via `pyright` if on PATH,
  Go via `gopls` if on PATH. Missing server → the edge keeps its static
  confidence and says so.
- Runs in the enrichment slot: after index, incremental by file hash, resumable,
  under the same one-enricher lock. Verdicts stored in `edge_judgements` with
  `source = 'lsp'` and confidence 1.0, re-applied after every index like jev's.
- Gate: on this repository, sample 50 resolved edges by hand; ≥ 95% right.
  Report the ambiguous-edge count before and after (`sgx enrich --precision`).

### 3.2 Runtime edges from the test suite
- `sgx trace` today is the agent-call trace, not a runtime trace. This is new.
- Build: run the repository's tests once under a Bun/Node `--cpu-prof`-style
  call recorder (TypeScript first; Python via `sys.setprofile` later). Store
  observed caller→callee pairs as edges with `source = 'runtime'`, confidence
  1.0, and `tests` edges as *observed* rather than three-hop reachability.
- Gate: `tests` edges that jev rejected in the recorded sample (18 of 25) must
  not appear as observed; observed edges that static resolution missed are
  counted and reported.

### 3.3 Confidence carried into every output
Every line `impact`, `prepare-to-edit` and the hooks print carries its
confidence and source (`static 0.5`, `jev 0.85`, `lsp`, `runtime`). The harness
spends a Claude turn only on facts below 0.8; above, it asserts.

## 4. Push, not pull (the hook feeds structure)

The hook already fires on nearly every step. It becomes the delivery channel.

### 4.1 Pre-edit brief
On `PreToolUse` for Edit/Write/`sgx edit` touching a symbol, attach — unasked,
≤ 12 lines, ≤ 400 tokens:
- callers with signatures (top 5 by confidence, count of the rest);
- tests that cover it (observed first, then static), as paths;
- co-change partners from git history (top 3);
- architecture rules the file is under; open PRs touching the file.
Skipped when the ledger says this session already received the same brief at
the same body hash (`SessionLedger`, docs/spec.md §8).

### 4.2 Post-read prefetch
On `PostToolUse` for `show`/Read of a symbol, attach outlines of the two
symbols the graph predicts are read next: the callee with the highest rank
that the session has not seen, and the covering test. Prediction is logged
with the ledger; **prefetch hit rate** (prefetched symbol later read anyway or
edited) is the health metric. Below 40% after 200 sessions, the feature is
turned off by `improve`.

### 4.3 Session start
Today: repo map. Add: for a git branch with commits ahead of main, the packed
context of the branch's diff (`packContext` with `workingSet`), and `recall`
lines for the files it touches. Budget 1,200 tokens total, unchanged.

Gate (4.1–4.3 together): turn reduction on edit and refactor tasks.

### Step 4 as built (2026-09-22)

`sgx hook pre-edit` (4.1) and `sgx hook post-read` (4.2) in `src/claude/brief.ts`, installed by
`sgx init --claude`. 4.3 (branch diff at session start) not built. Each hook runs in ~50 ms.

**Run against the step-1 baseline** (same plain rows; sgx arm rerun with the hooks;
`docs/ab/2026-09-22-shop-mcp-push.md`):

| Arm | Cost | Turns | Wall-clock | Checks | Mean score |
|---|---|---|---|---|---|
| plain | $1.51 | 99 | 332 s | 6/6 | 9.4 (7.9 when the same answers were judged the day before) |
| sgx, guard only (baseline) | $1.60 | 102 | 356 s | 6/6 | 7.8 |
| sgx, guard + push | $1.46 | 104 | 426 s | 6/6 | 8.2 |

The hooks fired: briefs on every edit, bug and refactor task (1–6 per task), prefetches on eight
of ten. Cost went from +7% to −3% against plain; turns did not fall (+5); first-try pass was 6/6
in both arms already. **Gate (≥ 15% fewer turns or a first-try gain) not met, on n = 1.** Two
edit tasks did drop turns (17→12, 18→13); the refactor rose (22→30) with the agent grepping for
importers four times despite the brief naming callers — the brief names callers of the symbol
under the edit, not importers of the module, which is what a move needs. Prefetch hit rate:
5 of 29 named files were later read (17%), under the 40% health line. The judge moved the plain
arm's identical answers from 7.9 to 9.4 between days and gave one passing edit a 0 for dropping a
trailing period, so score is not usable at n = 1; turns and checks are. Kept behind the default
install because it costs nothing measurable and cuts cost; not claimed as a win. Next: repeat
runs, a brief that names importers for module-level edits, and 4.3.

**Three runs per arm, importer brief included** (`docs/ab/2026-09-22-shop-mcp-push.jsonl`, 60
runs): plain 99/90/92 turns per pass, sgx 110/95/104; checks 18/18 on both; cost $4.43 vs $4.73.
**sgx is +10% turns on this repository, and that is not noise.** Per task medians: two edit
tasks better (16→13), the refactor worse (22→27), one exploration worse (4→9), the rest equal.
The push hooks stay installed (cheap, no failures caused) but on a 153-file repository where
plain Claude passes everything, the structure they add is read and then confirmed by grep — a
turn spent, not saved. The next test moves to a repository where grep does not suffice (§2:
payload, ~7,000 TS files), with symptom-only bugs and cross-file edits.

### Scale: payload, 9,142 files (2026-09-22)

`scripts/ab-tasks-payload.ts`, nine tasks, one run per arm, `--sgx-mode auto`, push hooks on
(`docs/ab/2026-09-22-payload.md`):

| Arm | Cost | Turns | Wall-clock | Checks |
|---|---|---|---|---|
| plain | $1.68 | 89 | 355 s | 6/6 |
| sgx | $1.92 | 110 | 508 s | 6/6 |

**Worse at scale, not better: +24% turns, +14% cost, same pass rate.** Plain Claude solved every
task in 5–19 turns by grepping an identifier from the prompt and reading whole files (1,365
tokens a read). The sgx arm used sgx this time (2–15 sgx calls a task, the session turned "wide"
and got the note) and it cost turns, in three ways visible in the traces:

1. **A denial is a turn.** The guard refused Reads, Globs and `ls` (1–3 a task) with the answer in
   the reason; the agent treated each as a failure and re-issued it another way.
2. **Learning sgx costs turns.** After the wide note the agent typed `sgx search` with a broken
   path, then `sgx show` on handles, then fell back to grep: four turns to reach what one grep gave
   the plain arm.
3. **Ranged reads multiply.** A long file denied whole was read in pieces.

The push hooks are not what lost: the brief and prefetch fired and the one refactor was 19→17.
The guard's deny-and-answer model is what lost, on tasks where the agent already knew which
identifier to grep. Indexing payload took 7.6 s; the repo map's flavors line filled the whole
budget on this monorepo until capped (fixed in 8b64e8b).

**The tasks still hand over the target.** Every prompt names an identifier or a spec path (the
harness pastes the failing test output, which names the file). A task where grep does not
suffice needs a symptom with no identifier in it, or a change whose consequences are in files
the prompt does not name and the agent cannot guess — none of the nine were that.

### Ablation on payload: the guard vs the push hooks (2026-09-22)

Same nine tasks, same plain rows; the sgx arm rerun with the guard in each mode, push hooks on
throughout (`docs/ab/2026-09-22-payload{,-nudge,-off}.jsonl`, one run each):

| Arm | Turns | Cost | Wall-clock | Checks | Guard denials |
|---|---|---|---|---|---|
| plain | 89 | $1.67 | 355 s | 6/6 | — |
| sgx, guard deny + push | 110 | $1.92 | 508 s | 6/6 | 11 |
| sgx, guard nudge + push | 137 | $2.21 | 701 s | 6/6 | 11 (as context) |
| **sgx, guard off + push** | **81** | **$1.65** | 447 s | 6/6 | 0 |

**The first sgx arm to beat plain on turns: −9%, at equal cost and pass rate, with the guard
off and only the push hooks on.** Per task: nested-read-access 6→4, refactor 19→12,
scoped-validation 11→10; two bugs +3/+1, one edit +3. Nudge mode was the worst of all: the
denial text lands as context and the agent acts on it, then greps anyway. One run each, so the
−9% is a direction, not a number; the ordering deny > nudge > plain > off is consistent with the
shop-mcp runs and with the traces (a denial is a turn; unrequested structure is not).

Decision: the guard is the wrong default for turn count. Next: `sgx init --claude` installs the
push hooks with the guard off, and a 3× run on payload of that arm against plain is the number
to claim or retract §4 on.

### Push mode, three runs per arm on payload (2026-09-22)

`docs/ab/2026-09-22-payload-push3.jsonl`, 54 runs, `sgx init --claude` default (push):

| Arm | Turns per pass | Total | Cost | Checks | Capped |
|---|---|---|---|---|---|
| plain | 89 / 127 / 88 | 304 | $5.95 | 18/18 | 0 |
| sgx push | 113 / 86 / 114 | 313 | $6.46 | 18/18 | 1 |

**+3% turns, +9% cost, same pass rate: the −9% from the single run was noise.** Per-task medians
are equal on seven of nine tasks; the refactor is consistently better with push (19 → 11/14/16),
the message edit slightly worse (10 → 12). The rename task is bimodal in both arms (14 or ~40
turns: the agent either uses `sed -i` across the four files or edits call site by call site and
loses its way), which alone moves a pass by 25 turns. Gate not met. Push stays the default because
the other wirings are measurably worse (deny 110, nudge 137 on the same tasks), not because it
wins.

**What this says about the thesis.** On tasks where the prompt names an identifier and plain
Claude passes first time, structure handed over unasked does not shorten the path: the agent
reads it and proceeds as it would have. The one task that consistently improved is the one whose
answer is a set of files the prompt did not name (the refactor's importers). That is the shape to
build the next task set from — no identifier in the prompt, consequences in unnamed files — and
the only kind of task on which §4 can still be shown to pay.

### Symptom-only bugs on payload (2026-09-22)

`scripts/ab-tasks-payload-hard.ts`: seven real fixes reverted, unit specs kept, prompts that name
no file, function or test (`docs/ab/2026-09-22-payload-hard.jsonl`, one run per arm):

| Arm | Turns | Cost | Checks | Range |
|---|---|---|---|---|
| plain | 102 | $1.99 | 7/7 | 12–22 turns |
| sgx push | 101 | $2.32 | 7/7 | 7–26 turns |

**Plain Claude finds a symptom-only bug in a 9,000-file repository in 12–22 turns and fixes all
seven first time.** Push mode ties on turns (three tasks shorter: 14→9, 14→7, 13→11; two longer:
14→26, 22→25) and costs 17% more, from the hook context added to every read. First-try pass has
nothing to move here either.

**Verdict on the §1 thesis, across three task sets and two repositories (shop-mcp 3×, payload
3×, payload symptom-only 1×): structure handed to Claude — asked for or unasked — does not reduce
turns on tasks Claude can already do, and Claude can already do everything tried, including
symptom-only bugs at scale.** The denials of the guard cost turns; the push hooks are neutral;
nothing built here made Claude faster. The one consistent gain was the refactor whose answer was a
set of unnamed importing files (19→11–16), too small a base to claim.

What was not tested and could still hold: tasks Claude fails first time (none found at this size
with unit-spec oracles), multi-session work where memory across sessions matters, cross-repository
changes, and correctness rather than speed (an edit verified against callers before it lands, §6).
Those are the remaining bets; turn count on single-session bugs and edits is not.

## 5. Task-shaped tools

Three tools replace the fifteen decisions a task takes today. Each is one
call, one answer, deterministic, SQLite-only unless stated.

### 5.1 `prepare-to-edit <ref>`
Body at L3, callers with signatures, covering tests, rules, co-change partners,
open-PR conflicts, and the ledger's "you already hold" references. Same content
as the pre-edit brief, unabridged, for the agent that wants it explicitly.

### 5.2 `prepare-to-fix <symptom>`
`hunt` in one call: ranked suspects with evidence lines, the probes it would
run, and the commit bisect window if history narrows it. Uses jev's blame
policy; offline falls back to static ranking and says so.

### 5.3 `verify-edit [--since <epoch>]`
Runs, in order, and returns one verdict:
1. `check` on the diff (rules, cycles, removed exports, stale docs);
2. type-check on the touched files only (tsc project references / pyright on
   the files);
3. the covering tests only (`testsFor` on the touched symbols, observed edges
   first), with the full suite deferred to `ship`.
Output: `ok` or the first failing item with the one line that matters, plus
what was skipped and why. Budget: never more than 600 tokens; the full log is
written to `.sgx/verify.log`.

MCP and CLI expose all three; the instructions block tells the agent these
three are the whole loop.

## 6. Verified edits before they land

`sgx edit` and the Edit hook gain a pre-check: an edit that changes a symbol's
signature is compared against its callers' call sites; one that adds an import
is checked against architecture rules and cycles. A breaking edit is **not
rejected** — that would be a dead end — but the result carries the consequence
first: `this changes login(user) → login(user, opts): 3 callers do not pass
opts: src/a.ts:12, …`. The agent fixes the callers in the same turn instead of
discovering them from a failed test run three turns later.

Gate: first-try-pass rate on edit and rename tasks.

## 7. jev between turns

jev answers fixed-shape questions in ~250 ms for a fraction of a cent. The loop
policies in `src/loop/policies/` (blame, finish, locate, owner, route,
verdict) already do this inside `hunt`. Generalise to the ordinary edit loop,
each as a policy with a fixture and a calibration table:

- **finish**: given the brief and the diff, is the task done? Below 0.6 the
  harness tells the agent what jev thinks is missing; above 0.9 it moves to
  `verify-edit` without asking Claude.
- **risk**: does this diff need a full test run, the covering tests, or none?
  Uses the stored risk score per symbol from enrichment.
- **impact-worthy**: is this edit's symbol one whose callers the agent must
  see? Governs whether the pre-edit brief is attached at all, so trivial edits
  stay quiet.

Each policy is off until its calibration on the harvested task set is measured
and recorded in this file; a policy whose decisions cost turns is turned off by
`improve`.

## 8. The learning loop per repository

- **Outcomes feed priors.** Where a bug actually was (the fixing diff) is stored
  against the symptom; `blame` reads the last N outcomes in this repository as
  examples in its jev prompt. Plain Claude cannot learn across sessions; this
  is the structural advantage.
- **`improve` closes automatically.** Findings that today become
  `.sgx/instructions.md` lines also flip feature flags: prefetch off when hit
  rate is low, a policy off when it costs turns, a tool hidden when it is never
  used. Every flip is logged and reversible.
- **Every session is a benchmark candidate** (§2).

## 9. Two destinations, built once the base is trusted

### 9.1 Plan from the graph
`sgx plan "<brief>"`: ordered tasks with symbols, tests and risk, partitioned so
that tasks touching disjoint symbol sets can run in parallel in worktrees
without merge conflicts. `src/harness/plan.ts` is the seed. Gate: a five-task
brief completes with parallel subagents at lower wall-clock than serial and
merges clean.

### 9.2 Ship
`sgx ship`: `verify-edit`, full suite, impact report, reviewers from file
history, PR text where every claim is a graph fact with its source. Gate: a
person reviewing the PR finds no claim they have to check by hand.

## 10. Config and boundaries

- All of §4–§7 behind `sgx.json` `"harness": { "brief": true, "prefetch": true,
  "verify": true, "policies": ["finish", "risk"] }`, defaults set by the gates.
- Network boundary unchanged: jev, the narrator, GitHub, sources. Language
  servers and test runs are local processes. `SGX_OFFLINE=1` disables jev
  policies; everything else keeps working.
- Nothing here reads generated text as signal (summaries stay payload).

## 11. Build order and gates

| # | Piece | Depends on | Gate |
|---|---|---|---|
| 1 | CI green; task set on unknown repos; `sgx ab harvest` | — | nightly table exists |
| 2 | Type-accurate resolution (3.1) | 1 | ≥ 95% of 50 sampled edges right |
| 3 | Pre-edit brief + prefetch + session start (4) | 1 | ≥ 15% fewer turns on edit/refactor |
| 4 | Runtime edges (3.2) | 1 | observed edges contradict none of jev's rejections |
| 5 | `prepare-to-edit`, `verify-edit` (5.1, 5.3) | 2, 3 | first-try pass up on edit tasks |
| 6 | Verified edits (6) | 2, 5 | first-try pass up on rename tasks |
| 7 | jev policies finish/risk (7) | 5 | calibration table; turns down |
| 8 | `prepare-to-fix` (5.2), outcomes feed blame (8) | 4, 7 | bug-task turns down |
| 9 | `improve` flips flags (8) | 3, 7 | one flip observed and correct |
| 10 | Plan, then ship (9) | all | their own gates |

Steps 2, 3 and 4 are independent and can be built in parallel once 1 exists.
A failed gate stops its column and is recorded here with the numbers; the
next independent step goes ahead.

## 12. What this is not

Not a chat memory, not embeddings, not a second agent framework. The graph is
the product; Claude stays the agent; jev stays the judge; the harness is the
thin thing between them that spends no turn it can avoid.
