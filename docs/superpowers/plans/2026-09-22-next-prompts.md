# Prompts for the next steps

Written 2026-09-22, after the agent-harness work measured out
(`2026-09-21-agent-harness.md`). Each section is one prompt for a fresh session: paste it whole.
Each is self-contained, states the evidence it starts from, and ends with a gate and a report
format. They are independent unless a prompt says otherwise. Order of value, as I see it:
A (correctness), B (memory), then E (benchmark hygiene, which every other one leans on), then
C, D, F.

Shared ground rules are repeated in every prompt on purpose, so none depends on this header.

---

## A. Verified edits: an edit that breaks its callers says so before the tests run

```
Build §6 of docs/superpowers/plans/2026-09-21-agent-harness.md — verified edits — and measure it
on correctness, not turns. Read that file first; its §4 verdict is the evidence you start from:
across three task sets (shop-mcp 3×, payload 3×, payload symptom-only) plain Claude passed every
task first time, so turn count and first-try pass had nothing to move. The claim left standing is
correctness on changes whose consequences are in files the prompt does not name.

## Ground rules
- Use sgx tools (where/find/search/outline/show/edit) over grep and cat. Run `sgx map` at the
  start, `sgx check --file <path>` after each edit.
- `bun test` and `tsc --noEmit` must pass before each step is called done. Tests never reach a
  network or a model; record and replay through fixtures.
- Every A/B number goes into the plan file as a table, real numbers only. The judge score is not
  usable at n=1 (identical answers scored 7.9 and 9.4 on two days); report turns, checks and the
  new oracle below. Gates are real: a failed gate stops that branch and is written down.
- Do not commit unless asked. If you do commit, one commit per step, attribution line as the
  session says.
- push mode is the default wiring (`sgx init --claude`); the guard is opt-in (`--auto`). Do not
  change that.

## What to build
1. A pre-check on `sgx edit` and on the Edit/Write PreToolUse hook (`sgx hook pre-edit`,
   src/claude/brief.ts): when the edit changes an exported symbol's signature (parameter added,
   removed, renamed, type narrowed, return type changed) or removes an export, compare the new
   signature against every call site the graph knows (edges of kind calls/imports/references into
   the symbol, with confidence). Report, in the brief, the callers that no longer fit:
   `this changes login(user) → login(user, opts): 3 call sites pass one argument:
   src/a.ts:12, src/b.ts:40, tests/login.ts:8`. Never refuse the edit: rule 1 of docs/routing.md
   is no dead ends. Confidence and source (static 0.5, jev, lsp) go on every named site.
2. Signature comparison from the parse layer's `signature` field plus a light argument-count
   check at call sites (the graph has `line` on edges; read the call expression from the source
   at that line). Type-level breakage is out of scope unless step C (type-accurate resolution)
   has landed; say so in the output when a site could not be checked.
3. `sgx verify-edit [--since <epoch>]` (§5.3): `check` on the diff, type-check on the touched
   files only, the covering tests only (`testsFor`, observed edges first if any), one verdict,
   ≤ 600 tokens, full log in `.sgx/verify.log`. Expose it as a CLI command and an MCP tool; add it
   to the instructions block as the way to finish an edit.
4. Fixtures: extend test/fixtures/mini with a function that has callers in three files and a
   test in one, so the pre-check has something to name.

## The oracle (build this first, before 1–3)
Correctness is measured as **defects that reach the check**: edits whose `check` fails, or whose
diff leaves a caller broken that the check does not cover (a type error or a grep of the old
arity). Add to scripts/ab.ts a per-run field `defects: { checkFailed: boolean; brokenCallers:
number; typeErrors: number }`, computed after the agent finishes by running the repository's
type-check on the touched package (payload: `pnpm --filter @payloadcms/translations build &&
pnpm --filter payload exec tsc --noEmit -p tsconfig.json`, ~2 s after the first) and counting
errors in files the diff did not touch.

## Task set
`scripts/ab-tasks-payload-callers.ts`, 8–10 tasks on ~/workspace/ab-repos/payload (5f9bcac,
indexed, pnpm installed with --ignore-scripts; `pnpm vitest run --project unit` runs in 14 s).
Each task changes a signature with 6–12 callers across ≥ 4 files; candidates with their caller
counts (from the graph):
- packages/payload/src/database/sanitizeWhereQuery.ts sanitizeWhereQuery — 11 callers / 10 files
- packages/payload/src/utilities/flattenAllFields.ts flattenAllFields — 11 / 9
- packages/payload/src/utilities/getRequestEntity.ts getRequestCollectionWithID — 10 / 10
- packages/payload/src/fields/config/types.ts fieldShouldBeLocalized — 9 / 9
- packages/payload/src/utilities/sanitizeSelectParam.ts sanitizeSelectParam — 8 / 8
- packages/payload/src/utilities/getSelectMode.ts getSelectMode — 7 / 7
Prompts name the change ("add a required `operation: 'read' | 'write'` argument and pass the
right value at every call site") and nothing else. `check` = type-check + the unit specs that
import the function. Verify each task's check passes on the unmodified repo before running.

## Gate
Three runs per arm (`--repeat 3`, ~$10), plain vs push-with-verified-edits. Gate: defects per
run fall by ≥ 50% with no rise in turns beyond 10%. Report the table (turns, cost, checks,
defects by kind) and the per-task medians. If plain Claude has zero defects on these tasks too,
say so — that is the result — and stop.

## Report
Per step: built and verified / built but gated / blocked (why). `bun test` and `tsc` output. The
A/B table. What you could not verify.
```

---

## B. Memory across sessions and repositories: does sgx make the second session cheaper?

```
Measure whether sgx's persistent state — the session ledger (docs/spec.md §8), recall
(docs/recall.md), the hooks' per-session state, and the workspace registry — makes a second
session on the same code cheaper or more correct than a first, against plain Claude Code which
starts from nothing each time. Read docs/superpowers/plans/2026-09-21-agent-harness.md first;
its §4 verdict says single-session turn count is not where sgx pays, and §8 names memory as an
untested claim. Design the measurement before building anything.

## Ground rules
- sgx tools over grep/cat; `sgx map` first; `sgx check --file` after edits.
- `bun test` and `tsc --noEmit` green per step. No test reaches a network or model.
- Real numbers in tables in the plan file. Turns and checks, not judge score, at n < 3.
- Do not commit unless asked. push mode stays the default wiring.

## Design first (write it into the plan file before code)
1. **Multi-session tasks.** A task is a sequence of 2–3 prompts on one repository, run as
   separate `claude -p` invocations with the same working tree, in order:
   - session 1 explores or edits an area;
   - session 2 is a follow-up that depends on what session 1 learned or changed ("now do the same
     for the globals update path", "the fix you made yesterday broke X; adjust");
   - optionally session 3 crosses to a sibling repository in the same workspace.
   Session 2's prompt must not restate what session 1 found. Both arms get the same prompts.
2. **What sgx carries between sessions today** and what it does not: the ledger's body hashes
   (only through the MCP `context` tool, which push mode does not install — check this),
   `.sgx/hooks/auto-*.json`, recall's ingested turns (are Claude Code transcripts of the *plain*
   arm's own sessions ingested? they must not be, or the arms leak). Write down exactly which
   state each arm has at the start of session 2, and prove it with a listing.
3. **Metrics:** session-2 turns and cost; session-2 first-try pass; whether session 2 re-reads
   files session 1 read (count from the trace); whether session 2 repeats a mistake session 1
   made and fixed.

## Build
- `scripts/ab.ts`: a `sessions: string[]` field on `AbTask`; the runner runs them in order in
  one clone, recording one Row per session with `session: n`, and clears nothing between them.
  The plain arm gets a fresh `claude` each session with no sgx; the sgx arm keeps `.sgx/`.
- Session start in push mode (§4.3, not built): for a tree with commits ahead of the base or a
  dirty working set, attach `packContext(task, { workingSet: true, budget: 1200 })` and the
  `recall` lines for the touched files. This is the one piece of memory an agent sees without
  asking; measure with and without it.
- Recall ingestion must be per-arm: the sgx arm's session 1 transcript is what session 2 may
  recall; the plain arm's transcripts must not be visible to the sgx arm. Add a test.

## Task set
`scripts/ab-tasks-sessions.ts`: 6 tasks on ~/workspace/ab-repos/payload and 4 on ~/workspace/
shop-mcp, each 2–3 sessions, mixing "explore then edit", "edit then fix the fallout", and one
cross-repository pair using `sgx repo add` (shop-mcp + a sibling you create from its docs, or two
packages of payload registered as repositories). Keys and checks as in the other task files;
the check runs after the last session.

## Gate
Three runs per arm. Gate: session-2+ turns fall ≥ 15% *or* session-2 first-try pass rises, with
no session-1 regression. Report per-session tables. If plain Claude's second session is as cheap
as sgx's — because the prompt carries enough, or because the model simply re-derives quickly —
say so and stop.

## Report
Design decisions and the state listing; per step built/gated/blocked; test and tsc output; the
tables; what could not be verified.
```

---

## C. The graph must be right: type-accurate resolution and runtime edges

```
Build §3.1 and §3.2 of docs/superpowers/plans/2026-09-21-agent-harness.md — language-server
resolution for the graph's ambiguous edges, and call edges observed from a test run — and gate
each on accuracy, not on agent speed. Read that file first. Nothing in `src/` speaks to a
language server today; `sgx trace` is the agent-call trace, not a runtime trace; `tests` edges
are three-hop reachability (docs/spec.md §3), which jev rejected in 18 of a 25-edge sample.

## Ground rules
- sgx tools over grep/cat; `sgx map` first; `sgx check --file` after edits.
- `bun test` and `tsc --noEmit` green per step; tests never reach a network or a model or
  require a language server on PATH (fixture the server's replies).
- Gates are real; a failed gate is written into the plan with numbers.
- Do not commit unless asked. Nothing here changes wiring defaults.

## §3.1 Type-accurate resolution
1. A resolver pass over **only the edges below confidence 0.9** (`SELECT … FROM edges WHERE
   confidence < 0.9`), asking a language server for the definition at the reference's position:
   TypeScript through `tsserver` (typescript is a dependency; drive it over stdio with
   `definitionAndBoundSpan`), Python through `pyright --outputjson` or the pyright LSP if on PATH,
   Go through `gopls` if on PATH. A missing server leaves the edge as it was and says so once.
2. Store verdicts in `edge_judgements` with `source = 'lsp'` and confidence 1.0, re-applied after
   every index exactly as jev's are (`applyEdgeJudgements`). A definition the server places
   outside the graph (node_modules, a .d.ts) resolves the edge to nothing rather than to a guess.
3. Run it in the enrichment slot: after index, incremental by file hash, resumable, under the
   same one-enricher lock (`src/semantic/auto.ts`); `sgx enrich --types` by hand.
4. Report before/after `sgx enrich --precision` on this repository and on
   ~/workspace/ab-repos/payload (111k symbols, 117k edges; index takes 7.6 s).
Gate: sample 50 resolved edges on this repository by hand (write the sample and your verdicts
into the plan, marked as your own labels); ≥ 95% right, else stop and say why.

## §3.2 Runtime edges from the test suite
1. `sgx trace-run <test command>` (name it to not collide with `sgx trace`): run the repository's
   tests once under a call recorder. For Bun/Node, use the V8 inspector `Profiler` over
   `--inspect` or `node --cpu-prof` and reconstruct caller→callee pairs from the profile's
   function locations (file, line, column) mapped onto the graph's symbols by span. Store observed
   pairs as edges with `source = 'runtime'`, confidence 1.0, and mark `tests` edges *observed*
   when a test function's frame is on the stack above the callee.
2. Observed `tests` edges replace reachability in `testsFor` when present; reachability stays as
   the fallback and is labelled as such in `impact` output.
Gate: on this repository, the `tests` edges jev rejected in the recorded sample must not appear
as observed; count observed edges static resolution missed and report them.

## §3.3 Confidence carried into every output
Every line `impact`, the pre-edit brief and `verify-edit` print carries `source confidence`
(`static 0.5`, `jev 0.85`, `lsp`, `runtime`). Update render tests and docs (README impact
section, docs/spec.md §3 and §6).

## Report
Per step built/gated/blocked; test and tsc output; the two gate tables; precision before/after;
what could not be verified (a server not installed, a language not covered).
```

---

## D. Task-shaped tools: prepare-to-edit, prepare-to-fix, verify-edit

```
Build §5 of docs/superpowers/plans/2026-09-21-agent-harness.md — three task-shaped tools — as
CLI commands and MCP tools, gated on whether agents use them at all. Read that file first, and
its §4 verdict: agents do not reach for graph tools (12 `impact` calls in 5,700), and pushing
structure unasked did not cut turns. So the gate here is adoption, not speed: if the tools go
uncalled in the A/B harness, they are not worth carrying.

## Ground rules
- sgx tools over grep/cat; `sgx map` first; `sgx check --file` after edits.
- `bun test` and `tsc --noEmit` green per step; tests never reach a network or a model.
- Real numbers in the plan file; gates are real. Do not commit unless asked.

## Build
1. `prepare-to-edit <ref>`: body at L3, direct callers with signatures and confidence, covering
   tests (observed first), architecture rules the file is under, co-change partners, importers
   of the file, open PRs touching it (from the GitHub cache only), and the ledger's "you already
   hold" references. Same content as the pre-edit brief, unabridged.
2. `prepare-to-fix <symptom>`: `hunt` in one call — ranked suspects with evidence lines, the
   probes it would run, the commit-bisect window if history narrows it. Offline (`SGX_OFFLINE=1`,
   no jev key) it ranks on the graph alone and says so.
3. `verify-edit [--since <epoch>]`: if prompt A has landed, reuse it; else build it as A step 3
   describes (check on the diff, type-check touched files, covering tests only, one verdict,
   ≤ 600 tokens, `.sgx/verify.log`).
4. MCP: three tools in src/mcp/tools.ts, marked always-loaded; the instructions block says these
   three are the whole loop for a code change. Classic mode installs the MCP server; push mode
   does not — add a `sgx init --claude --tools` flag that installs push hooks *plus* the MCP
   server with only these three tools loaded, and measure that arm.

## Measurement
Run scripts/ab-tasks-payload.ts and scripts/ab-tasks-payload-hard.ts (16 tasks) with
`--sgx-mode tools` against the plain rows already in docs/ab/2026-09-22-payload*.jsonl (copy the
plain rows into the new jsonl first; the runner skips rows it has). Count calls to each of the
three tools per run (the `calls` field), turns, checks, cost.
Gate: the three tools are called in ≥ 50% of runs *and* turns do not rise more than 10%. If
they go uncalled, the result is that agents will not pick up a tool because it is well-shaped;
record it and stop.

## Report
Per step built/gated/blocked; test and tsc output; the adoption and cost table; what could not
be verified.
```

---

## E. Benchmark hygiene: the harness everything else is judged by

```
Make the A/B harness (scripts/ab.ts, docs/ab.md, docs/ab/*.jsonl) trustworthy enough to gate
features on, and settle three open items around it. Read docs/superpowers/plans/
2026-09-21-agent-harness.md §2 and the results tables under §4 first: the harness told us the
truth this week (three task sets, no lift), but its judge is noisy and its oracles are thin.

## Ground rules
- sgx tools over grep/cat; `sgx map` first; `sgx check --file` after edits.
- `bun test` and `tsc --noEmit` green per step; tests never reach a network or a model.
- Do not commit unless asked. Every run costs money; say what a run will cost before starting
  it, and do not run more than $15 without saying so first.

## Steps
1. **Judge noise.** The blind judge scored identical plain-arm answers 7.9 one day and 9.4 the
   next, and gave a passing edit a 0 for dropping a trailing period. Either fix it — three judge
   calls per pair with the median, the checklist points made falsifiable ("names function X in
   file Y"), a rubric line that says formatting is not a wrong claim — or demote it: report turns,
   checks and defects as the headline and the score as a footnote. Measure repeatability with
   `bun run ab --rejudge 3 --from docs/ab/2026-09-22-payload-hard.jsonl` before and after.
2. **Integration-test oracle.** Unit specs let plain Claude pass everything. payload's `int`
   project needs MongoDB (`pnpm test:int`, or `test:int:sqlite` for the drizzle path with no
   server — check whether sqlite is enough for the collections/access-control suites). Make the
   harness able to run one integration suite as a task's check, with the database started once per
   run (Docker `mongo` or the sqlite path), and write 5 tasks whose only oracle is an
   integration spec: reverted fixes from `git log --grep fix` whose test lives under `test/*/int.spec.ts`
   (07d392e access-control, 4f83d03 fields-relationship, 25df677 auth are candidates). Verify
   each seed fails the int spec before running.
3. **Second unknown repository.** One mid-sized Python repository (pytest, no database) into
   ~/workspace/ab-repos/, indexed, with 8 tasks written from its code in the style of
   scripts/ab-tasks-payload-hard.ts. Ask the user which repository before cloning if none is
   named; suggest two.
4. **Harvest to tasks.** `bun run ab --harvest` prints candidates; add `--write <file>` that
   emits a task file skeleton (id, kind, seed from the commit's code hunks reverted, check from
   the covering tests) with `prompt` and `key` left as TODO for a person. Never fills the key.
5. **The context-eval gate.** CI's `bun run eval:context --min-recall 0.75` has failed since
   before this work: the `self` cases score 28/50 at HEAD and at 1df2edd. Present the user the
   three options (retire stale cases, lower the gate to the measured value with a note, make the
   step recorded-not-gated like `bench`) with the per-case misses, and do what they choose. Do
   not choose for them.
6. **Nightly.** `bun run ab` needs a Claude login and ~$2–8 a run, so it cannot run in GitHub
   Actions. Write `scripts/ab-nightly.sh` for a launchd/cron job on the user's machine that runs
   the three task sets with `--repeat 1`, appends to docs/ab/, regenerates the .md files, and
   opens nothing. Document it in docs/ab.md. Do not install it; show the plist.

## Report
Per step built/gated/blocked; test and tsc output; the rejudge repeatability numbers; the
integration-oracle task list with seed verification; what could not be verified.
```

---

## F. The concept layer: park it properly

```
Small follow-ups to the semantic layer, from docs/superpowers/plans/
2026-09-21-second-model-proposal.md (Verification and Open questions). None is a bet; each is
either a tidy-up or a cheap measurement. Read that file first.

## Ground rules
- sgx tools over grep/cat; `sgx map` first; `sgx check --file` after edits.
- `bun test` and `tsc --noEmit` green per step; tests never reach a network or a model (jev and
  the narrator replay from .sgx/semantic.json and .sgx/narrator.json).
- Do not commit unless asked.

## Steps
1. **Routing policy on new questions.** The routing eval labels were written by the model on the
   same questions the proposals were fitted to. Take the next 30 distinct `where` questions from
   the call ledger (`tool_calls` in .sgx/graph.db, plus ~/.claude/projects/*/…jsonl transcripts
   — the script in the proposal's Verification section shows how), label them blind, and score
   lexical / jev / auto against both vocabularies (drop `concepts` from sgx.json temporarily for
   the old one). Then decide, from those numbers only, between the current policy and "route only
   empty matches, keep a weak lexical match when jev abstains" (38/53 vs 36/53 on the fitted set).
   Write the table into the proposal.
2. **Summaries in the UI.** `sgx narrate` output is stored and served nowhere by default. Show a
   concept's summary on the `/concepts` page row and a directory's summary as a header on the file
   index page, each with its `generated: <model> <date>` label, only when a summary is fresh
   (`freshSummaries`). No pack changes. Verify in the browser.
3. **Directory concepts with meaning.** 30 of 56 concepts are "code under the X directory", which
   is why jev abstains. Run `sgx enrich --propose 12` and, as the host agent, write criteria for
   the directory concepts that describe what the code does; leave them unticked in
   .sgx/concepts.suggest.md for the user. Do not accept them yourself.
4. **Boundary sentence check.** grep README, docs/spec.md, docs/routing.md and site/reference.*
   for every statement about what reaches a model or the network, and make sure each is the
   same statement (spec §14 "The boundary" is canonical). Fix any drift; rebuild the site.

## Report
Per step done/not; test and tsc output; the routing table; what could not be verified.
```

---

## G. Feature-level tasks: find work plain Claude fails

```
Every task set so far — 30 tasks across shop-mcp and payload, including seven symptom-only bugs
on a 9,000-file repository — was passed first time by plain Claude Code, so no harness feature
could show a first-try-pass gain (docs/superpowers/plans/2026-09-21-agent-harness.md §4 verdict).
Find the task shape where plain Claude fails, or show that with unit-and-integration oracles at
this size it does not. This prompt is a search, not a build.

## Ground rules
- sgx tools over grep/cat; `sgx map` first.
- No source changes in sgx except scripts/ and docs/. Tests and tsc stay green.
- Say what each run costs before running; stop and ask past $20 total.
- Do not commit unless asked.

## Steps
1. Read the traces in docs/ab/2026-09-22-payload*.jsonl (`trace` field) and list what plain
   Claude did on every task in ≤ 25 turns: how it found the target, whether it ran tests, whether
   it reproduced first. Write down what a task would have to withhold or demand to break that
   pattern.
2. Write 8 tasks on ~/workspace/ab-repos/payload of three harder shapes, each with a check that
   can fail:
   - **feature across layers**: add a small option end to end (config type → sanitize → operation
     → REST/GraphQL surface → a new unit spec you write and ship in the task's check via a hidden
     spec file the runner copies in after the agent finishes — add that mechanism to scripts/ab.ts
     as `hiddenCheck: { file, contents }`);
   - **bug whose test is two hops away**: revert a fix whose spec is in another package
     (packages/drizzle fix, spec in packages/db-postgres or test/*/int.spec.ts if prompt E's
     integration oracle exists);
   - **change with a wide blast radius**: a rename or signature change whose callers include a
     generated file or a re-export chain (`packages/payload/src/exports/*.ts`), where the
     type-check is the oracle (`pnpm --filter @payloadcms/translations build && pnpm --filter payload exec tsc --noEmit -p tsconfig.json`).
3. Run plain only, once (`--only` the plain arm is not supported: run both arms but read the plain
   column; or add `--arms plain` to scripts/ab.ts). Report first-try pass per task.
4. If plain fails ≥ 3 of 8: that set is the new gate set; write it up as
   scripts/ab-tasks-payload-fail.ts and run the push arm 3× against it. If plain passes all 8:
   write that result into the plan as the finding, with the traces that show how, and stop.

## Report
The pattern analysis from step 1; the 8 tasks with seed verification; the plain-arm table; the
decision from step 4; what could not be verified.
```
