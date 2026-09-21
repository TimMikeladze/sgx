# Proposal: a second model beside the judge

Status: **partly built, 2026-09-21.** A1 (cached routing), B1 (narrator +
summaries) and C (concept proposals) are built and tested. B1's value gate
**failed** (no recall lift at a fixed budget), so B2a/B2b were not built and the
checker (step 3), which only they need, was not run. Results are under
[Verification](#verification). Claude reviewed the proposal twice before the
build; facts about the code are named by file, and anything marked *assumption*
is unverified.

| Step | Outcome |
|---|---|
| 1. A1 auto-route weak `where` through jev, cached | built and verified |
| 2. B1 concept/directory summaries | built and verified; **value gate failed** |
| 3. jev checker for generated claims | not built — gated: only B2 needs it, and B2 is gated |
| 4. B2a per-symbol `purpose` | not built — gated by B1 |
| 5. B2b remaining fields | not built — gated by B1 |
| 6. C concept proposals | evidence gate passed; built and verified; 7 of 8 proposals accepted, routing eval re-run |

## The goal

Add semantic knowledge to the graph that the source does not state — intent,
purpose, invariants, relationships. The semantic layer today cannot: jev
(TypeSafe System One, `jev-latest`) only classifies against a vocabulary built
from the source's own words (roles, directories, packages, flavors), so the
graph holds labels, never new information. A generative model is needed for
that; jev stays the calibrated judge of anything with fixed answers.

**Honest framing: generated facts are *inferred*, not new knowledge.** A model
reading a body infers and paraphrases. Knowledge genuinely from outside the
source enters only two ways: the model's knowledge of libraries and domain
conventions, and context sgx hands it (callers, callees, concept membership).
Every generated fact is labelled and scored as an inference, never presented as
a measured fact.

## What each model does

- **jev — fixed-shape questions only.** Concept membership, edge precision,
  routing a question onto existing concepts, and (new) checking generated
  claims. Calibrated, incremental by body hash, fixture-recordable.
- **Generative model — inferred facts**, each stored as its own row:
  - **B1: summaries**, per concept or directory first, then per symbol.
  - **B2: structured facts** per symbol in typed fields, so jev can check them.
  - **C: concept proposals** where the vocabulary is sparse, human-accepted.

## The additions, in build order

### 1. A1 — auto-route weak `where` matches through jev (side fix, no new model)

`where` matches lexically by default (`src/semantic/query.ts`); the spec
documents the failure (docs/spec.md:704). `--route` fixes it with one jev call
(`src/semantic/route.ts:33`) but is opt-in and never cached. On a weak match,
spend the `routeConcepts` call automatically and cache it in SQLite.

- Cache key: question hash + vocabulary epoch, so an enrich pass that changes
  the vocabulary invalidates old routes.
- Keeps jev's calibrated `NO_CONCEPT` probability (`src/semantic/route.ts:30`),
  which is what lets `where` say strong, weak or absent honestly. A general LLM
  would lose it — LLM routing (old A2) only if the routing eval shows jev losing.
- Off under `SGX_OFFLINE=1` or with nothing enriched; lexical answer as before.

### 2. B1 — concept/directory summaries (the value gate)

One sentence per concept or directory, generated from its member symbols'
signatures, docs and bodies. Orders of magnitude fewer calls than per-symbol,
less hallucination surface. Served in `context` packs only.

**Gate:** `bun run eval:context` with and without summaries at a **fixed pack
token budget** (summaries displace signatures; a lift measured with a bigger
pack proves nothing). No B2 unless B1 shows a lift.

### 3. The jev checker — precision/recall before anything relies on it

For each generated claim, a jev `score` question: does the evidence support
this claim? Stored as the fact's confidence; facts below a threshold are not
served. This is where the two models genuinely work together.

Known limits, to test rather than assume:

- **It pulls toward the stated.** "Does the body support this?" passes
  paraphrases and may reject exactly the inferences worth having (intent,
  invariants). The evidence it sees must match the claim: body for purpose,
  body + callers for relationships.
- **Calibration is unverified.** jev's calibration was measured on concept
  choice; claim-support is a different question.
- **Gate:** precision and recall of the checker on a hand-labelled sample of
  generated claims (supported / unsupported / unverifiable). Threshold chosen
  from that table, not guessed.

### 4. B2a — per-symbol purpose

One typed `purpose` field per symbol, checked by jev. Most of B2's value is
here. Same incremental pass shape as enrichment (body-hash keyed, batched,
resumable).

### 5. B2b — the remaining typed fields

- **Side effects: derive statically first.** Calls into filesystem, network,
  database or process state are in the graph already — true by construction
  and free. The model only fills gaps the graph cannot see.
- **Relationships:** generated from body + callers/callees, checked with the
  same evidence.
- **Invariants: last**, and only behind a high checker threshold — the most
  hallucination-prone field.
- **Not "owning subsystem":** that is concept membership, which jev already
  decides.

### 6. C — concept proposals (only if the gap is real)

The model reads symbol names, paths and the existing vocabulary and proposes up
to N concepts with descriptions, as `suggest.md`-style output for a human to
accept. Accepted ones become normal repo-derived concepts. Gate first: the
`NO_CONCEPT` rate from A1's cache and the share of symbols with a low top-
concept probability. If both are low, skip C.

## Keeping generated facts honest

- Own table, keyed by body hash (or member-set hash for concept summaries),
  with model name, date and checker confidence.
- A stale hash hides the fact rather than showing it.
- Marked wherever rendered — an explicit `generated:` label with model and date.
- Below the checker threshold: stored, not served.
- **Never an input to concept judgements, edge precision or routing.** Generated
  text is payload, not signal.

## Where the text gets written

- **Core passes (B1, B2): a new seam** — a separate `Narrator` interface in
  `src/semantic/narrator.ts` (name TBD), not a second `Judge`
  (`src/semantic/types.ts:62`); its jobs share nothing with
  `judge(subjects, vocabulary)`. Each entry point: check config → check offline
  → check cache table → call → store with model + date + source hash. Gated in
  `sgx.json` like `enrich: "auto"` (e.g. `"narrator": { "summaries": "ask" }`),
  blocked by `SGX_OFFLINE=1`, replayed in tests from `.sgx/narrator.json` as
  `FixtureJudge` replays judgements. The host agent cannot carry a pass over
  thousands of symbols: it burns the user's agent context and is not
  reproducible.
- **Small jobs (C): the host agent** through an sgx command — sgx emits the
  materials, the agent writes proposals back. No key needed for the smallest
  job.
- Provider: explicit model and effort, never silently changed (the
  `jev-provider` convention). Reuse `jev-provider` as a library or define a tiny
  local protocol — decide when B1 passes its gate. **Decided while building B1:**
  `jev-provider` is Racket (`../jev-lang/packages/jev-provider`), so not reusable
  from Bun; `src/semantic/narrator.ts` is the tiny local protocol —
  `Narrator.narrate({key, system, prompt, maxTokens})` with an Anthropic SDK
  transport (default), an opt-in `claude` CLI transport, a fixture replayer and a
  recorder. Model `claude-haiku-4-5-20251001`, thinking off, temperature 0.

## What this must NOT become

- **No generative model in concept judgements.** Calibration, incremental
  re-judging and fixture-recordable tests are the product (docs/spec.md §14).
- **No generative model for edge precision.** `--edges` chooses over graph
  candidates with stored verdicts; nothing to add.
- **No hidden network boundary.** One new seam, config-gated, offline-blockable,
  fixture-recordable.

## Costs

- The measured jev pass is ~2.3 M input tokens for 1,694 symbols — ~1,360
  tokens/symbol (docs/spec.md:678), not ~900.
- A full per-symbol generation pass: *estimate* ~25× the concept pass at
  Haiku-class pricing ($2–3 on this repo); B2's structured output costs more
  output tokens than a one-line summary, so above that. The checker adds one jev
  call per claim. Incremental afterwards.
- Concept summaries: orders of magnitude cheaper. Measure on a real run before
  quoting any of these as fact.

## Open questions

1. Workspace-shared routing (`where --all`): the cache key includes a per-repo
   vocabulary epoch, so sharing needs a per-repo key.
2. Should summaries ever reach `show`/the CLI/UI, or stay in packs? Decide from
   B1's eval. **Decided 2026-09-21:** packs carry them only under
   `sgx context --summaries` (no default lift, fewer symbols). Follow-up, not
   built: show them in the UI (`/concepts` rows, directory headers), where they
   cost no context budget.
3. **The boundary sentence.** README.md:578 already says "`sgx enrich` and
   `sgx where --route` are the only commands that reach the model"; spec.md:680
   says "`sgx enrich` is the only command" plus the `--route` exception. A1
   makes `where` reach jev on weak matches, the narrator adds a second model,
   and the in-flight auto-enrich plan (`2026-09-21-auto-enrich.md`,
   `src/semantic/auto.ts`) lets `index`/`watch` trigger enrichment. Reconcile
   into one boundary statement; change README, spec §14 and `docs/routing.md`
   in the same commit. **Done:** spec §14 "The boundary" and README "Keys and the
   network" now state the three ways in (enrich, incl. auto; `where` routing on
   weak/empty matches or `--route`; `sgx narrate`, incl. `summaries: "auto"`),
   all blocked by `SGX_OFFLINE=1`; `site/reference.*` regenerated from README.

## Verification

Offline: every entry point has fixtures (`route.test.ts`, `narrator.test.ts`,
`proposals.test.ts`; recorded routes in `.sgx/semantic.json`, recorded texts in
`.sgx/narrator.json`). `bun test`: 649 pass, 1 skip, 0 fail. `tsc --noEmit`: clean.
Tests never reach a network: `test/helpers/preload.ts` now clears
`$TYPESAFE_API_KEY`, `$SGX_TYPESAFE_API_KEY` and `$ANTHROPIC_API_KEY`.

### Routing eval (step 1)

53 questions. 23 are every distinct `where` question on record for this
repository: 15 from the call ledger (`tool_calls` in `.sgx/graph.db`) and 8 more
from this project's agent transcripts — fewer than 50 exist, so **30 were written
by Claude before looking at the vocabulary** to top up. Each question was
labelled with the concept(s) a person would accept, or "none" when no concept
should answer (another repository, a bare symbol name). **The labels are Claude's
own judgement, written after seeing the vocabulary but before seeing either
answer — provisional, to be checked by a human.** A hit is the top concept being in
the label set, or an empty answer for a "none" label. Live jev (`jev-1.13.0`).
Per-question rows: [2026-09-21-route-eval.tsv](2026-09-21-route-eval.tsv).

| Questions | n | Lexical | jev routing | Auto policy (lexical if strong, else routed) |
|---|---|---|---|---|
| Real (ledger + transcripts) | 23 | 13 (57%) | 13 (57%) | 13 (57%) |
| Written to top up | 30 | 17 (57%) | 11 (37%) | 16 (53%) |
| **All** | **53** | **30 (57%)** | **24 (45%)** | **29 (55%)** |
| Where auto-routing fires (lexical weak or empty) | 25 | 11 | 10 | — |

jev chose "none of these" on 29 of 53 questions, and on 22 of the 40 whose answer
is in this repository: the vocabulary is mostly directory names ("code under the
claude directory"), so a question about the guard or hooks has nowhere to land.
Routing gained "where do we prove who the caller is…" (→ `auth`) and lost
"architecture rules" (lexical weak `validation` was right; jev abstained) and a
scaffold question about another repository (jev picked `validation`). **On this
sample auto-routing is a net −1** against lexical alone; it is built as specified
(on by default, `"route": "off"` to disable), and whether to keep the default is
your call. Its clearer value is honest abstention on out-of-repository questions.

### Routing eval after accepting proposals (step 6 follow-through)

On 2026-09-21 a person accepted 7 of the 8 proposals (all but `handles`) and the
repository was re-judged: `sgx enrich --force`, 2,495 symbols against 56
concepts, 4,558,656 input tokens, 24 s. Before re-running, the labels were
extended to the new concepts, again by Claude and again before seeing either
answer (22 of 53 labels changed: a new concept added to the accepted set, or, for
the two harness questions, replacing "none"). Per-question rows:
[2026-09-21-route-eval-v2.tsv](2026-09-21-route-eval-v2.tsv).

| Questions | n | Lexical | jev routing | Auto policy |
|---|---|---|---|---|
| Real | 23 | 15 | 16 | 14 |
| Written to top up | 30 | 23 | 16 | 22 |
| **All** | **53** | **38 (72%)** (was 30) | **32 (60%)** (was 24) | **36 (68%)** (was 29) |
| Where auto-routing fires (lexical weak or empty) | 15 | 11 | 9 | — |

"None of these" on questions answerable in this repository fell from 22/40 to
14/42. The accepted concepts lifted both paths by eight questions. Routing weak
matches still costs two on this sample: "where is decide defined in guard" and
"where are architecture rules checked", where the lexical weak guess was right
and jev abstained. Routing only *empty* matches would have tied lexical at 38
here (it gains "prove who the caller is", loses the scaffold question); with 15
questions in that bucket the difference is within noise, so the policy is left
as the proposal specifies.

### B1 summary eval (step 2, value gate)

`bun run eval:context` with and without `--summaries`, same per-case budgets.
Summaries came from a real pass over this repository; the 9 `mini` cases have
none, so they are identical by construction.

| | Recall | Cases fully covered | Mean tokens | Mean symbols packed |
|---|---|---|---|---|
| Without summaries | 48/68 (70.6%) | 17/30 | 1,271 | 26.8 |
| With summaries | 48/68 (70.6%) | 17/30 | 1,273 | 24.9 |

All 21 `self` packs carried summaries (41 lines, ~137 estimated tokens a pack).
**No lift: gate failed.** Steps 4 and 5 stopped; step 3 not run (only they need
it). Note for whoever revisits this: `eval:context` scores whether expected
*symbols* are packed; a summary is not a symbol and, being payload rather than
signal, never steers selection — so this eval can at best tie. A lift, if there is
one, would have to be shown by an answer-quality eval (e.g. the A/B harness),
which the proposal did not name as the gate. The threshold was not changed.

**Cost of a real run** (this repository, `claude-cli` transport — no
`$ANTHROPIC_API_KEY` or `ant` profile on the machine, so the Messages API
transport was only exercised against a recorded response):

| Subjects | Input tokens | Output tokens | USD (Haiku 4.5 list, $1/$5 per MTok) | Wall clock | Pre-run estimate |
|---|---|---|---|---|---|
| 74 (43 concepts, 31 directories) | 139,247 | 3,341 | $0.156 | 54 s at concurrency 4 | 89,004 in, 3,700 out, $0.108 |

The input includes the CLI's own per-call overhead (~340 tokens a call measured
on an empty prompt, ≈25k of the total); the API transport would send less.
Sample outputs:

- `dir:src/context` — "packContext and packSummaries select task-relevant symbols via personalized PageRank over a CSR graph adjacency, then greedily upgrade fidelity within token budget."
- `concept:auth` — "requireToken and findToken retrieve GitHub tokens from environment variables or gh CLI, while requireApiKey and hasApiKey manage Semantic API credentials, and judgeAvailable checks judge service connectivity."

### Checker eval (step 3)

Not run: gated by B1.

### C evidence gate (step 6)

"Low" was fixed at < 20% for both measures before computing them.

| Measure | Value |
|---|---|
| Routes in `route_cache` where "none of these" won | 29/53 (55%) |
| … among questions answerable in this repository | 22/40 (55%) |
| Judged symbols whose top concept probability < 0.5 | 256/1,665 (15.4%) |
| … < 0.35 (the serving threshold) | 23/1,665 (1.4%) |

The abstention rate is high, so C was built: `sgx enrich --propose [n]` prints the
materials (~3.4k tokens on this repository), `sgx enrich --accept` copies ticked
proposals into `sgx.json` `concepts`. As the host agent, Claude wrote 8 unticked
proposals for this repository to `.sgx/concepts.suggest.md` (agent-guard,
agent-wiring, symbol-resolution, context-packing, bug-hunt, handles, tool-usage,
agent-harness). None is accepted; whether they fix the abstentions is unmeasured
until a person accepts some and re-runs `sgx enrich --force` and the routing eval.

## Review log (2026-09-21)

First pass:
- A split: auto + cached jev routing now; LLM routing only if jev loses.
- Routing cache keyed on vocabulary epoch.
- Cost corrected (~1,360 tokens/symbol); fixed-budget eval required.
- Eval questions from the real call ledger; boundary citation corrected.

Second pass (goal reframed to adding knowledge the source does not state):
- Generation becomes the core; A1 a side fix.
- Framed as inference, not new knowledge.
- jev as checker of generated claims, gated on measured precision/recall;
  evidence must match the claim.
- B2 trimmed: side effects static first, invariants last, owning subsystem
  dropped (duplicates concept membership).
- Narrator seam chosen for core passes; host agent only for small jobs.
- Build order: A1 → concept summaries → checker P/R → per-symbol purpose →
  other fields → C.
