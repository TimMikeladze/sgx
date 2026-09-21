# `sgx build`: a programmable harness on the graph

`sgx loop` fixes one defect: it locates a symbol, routes it, hands a worker a packed brief, runs the
covering tests itself and lets `sgx-finish` decide. That loop is *bug-shaped* — it cannot start work
that has no symbol yet, its verification is "the tests that cover the target", and its stages are a
hard-coded sequence inside `fix()`.

`sgx build` is the same machinery made **generic, programmable and autonomous**: a brief becomes a
task graph, each task runs a **flow** of named stages you can reorder, add to and configure, the
orchestrator runs **your** checks, and the decisions that used to need a person — how much model to
spend, whether the work is done, whether a question must wait for a human — are typed jev policies
fed facts the graph already holds.

```text
brief ─▶ PLAN     a planner agent writes a task graph; --tasks skips it
           │
        schedule: dependencies, then impact ∩ co-change overlap
           ▼
      per task, in a worktree of its own, up to `attempts` times:
        ROUTE    sgx-route picks a tier from graph facts
        CONTEXT  packContext builds the brief, budgeted and deduped
        WORK     a worker edits (jev provider spine; fx, claude, codex)
        VERIFY   the orchestrator runs the task's checks
        REVIEW   (optional) a read-only agent reads the diff
        FINISH   sgx-finish accepts, retries, asks the owner, or gives up
        COMMIT   one commit, then the run branch fast-forwards to it
           ▼
      questions: sgx-owner answers them, or the inbox waits for a person
```

Nothing touches the working tree. Every task is a worktree; every accepted task is one commit; the
run branch (`sgx/run-<id>`) is where accepted work accumulates, so task *n+1* builds on task *n*.
`main` is never written.

Accepted work joins the run branch **one task at a time**: a fast-forward when the branch has not
moved, and otherwise a `merge-tree` merge made without a checkout. Two tasks whose footprints said
they were disjoint and that conflict anyway keep their own branch and are reported — a conflict
there means the footprint was wrong, which is worth seeing rather than resolving silently.

## What is new against `sgx loop`

| | `sgx loop` | `sgx build` |
| --- | --- | --- |
| input | one symptom | a brief, or a task file, or both |
| target | an existing symbol (hunt or `--target`) | a symbol **or** declared paths — new files are ordinary work |
| verification | the target's covering tests | configured checks: commands, covering tests, contract drift |
| stages | fixed inside `fix()` | a `flow` list; stages are registered by name, and `command` stages are pure config |
| accumulation | branch per fix, nothing merged | run branch fast-forwards after each accepted task |
| questions | escalate and stop | `sgx-owner` answers with a logged assumption, or the inbox waits |
| interruption | start again | `state.json` per run; `--resume <id>` |

## Configuration: three layers

```text
~/.sgx/harness.json        global    your preferences, every repository
<root>/sgx.harness.json    project   the team's, committed and reviewed
<root>/.sgx/harness.json   local     this machine's, never committed
          ↓
      environment (SGX_PROVIDER, SGX_MODEL, SGX_EFFORT, SGX_BUDGET_USD)
          ↓
      flags (--provider, --model, --budget, --parallel, --attempts, --human)
```

Nearer wins. **Objects merge key by key** — a project that names a model keeps the provider your
global file chose — and **a list is replaced whole**, because half a `flow` from one file and half
from another is a pipeline nobody wrote.

The split is not arbitrary: `.sgx/` is gitignored in its entirety (sgx writes a `.gitignore` of
`*` into it), so a file there *cannot* be shared. `sgx.harness.json` at the root is the one that
can, which makes it the right place for the flow, the checks and the team's provider choices, and
leaves `.sgx/harness.json` for "on my machine, use fx".

```sh
sgx build init            # sgx.harness.json  (project, committed)
sgx build init --local    # .sgx/harness.json (this machine)
sgx build init --global   # ~/.sgx/harness.json
sgx build ... --no-global # ignore the global layer for this run
```

`sgx build agents` ends with the files it actually read, in merge order.

Every field is optional; the defaults below are what an unconfigured repository gets.

```json
{
  "human": "none",
  "attempts": 3,
  "parallel": 2,
  "contextBudget": 3000,
  "flow": ["route", "context", "work", "verify", "finish", "commit"],
  "checks": [
    { "name": "tests", "kind": "tests" },
    { "name": "drift", "kind": "drift" }
  ],
  "agents": {},
  "tiers": {
    "light":    { "effort": "low" },
    "standard": { "effort": "medium" },
    "deep":     { "effort": "high" }
  }
}
```

- **`agents.<role>`** (`worker`, `plan`, `review`, `owner`) and **`tiers.<tier>`** are provider
  targets: `provider`, `model`, `effort`, `budgetUsd`. See **Which model does what**, below.
- **`checks`** are what the orchestrator runs, never the worker's self-report:
  - `{"kind": "command", "run": "bun run typecheck"}` — any shell command, in the worktree.
  - `{"kind": "tests"}` — the covering tests for the task's symbols, via `testFilesFor`; for a task
    with no symbol yet, the repository's test command over the files it declared.
  - `{"kind": "drift"}` — `sgx check`, counted against the same check before the attempt.
  - `kinds: ["code", "test", "docs", "setup"]` restricts a check to some task kinds.
  - `optional: true` reports the failure without failing the attempt.
- **`review`** is a stage, not a default: add it after `verify` and set `agents.review` to have a
  read-only agent read the diff against the task. Its issues go into the next attempt's brief; a
  reviewer that cannot be reached is not a failed attempt.
- **`flow`** is the programmable part. An entry is a registered stage name, or an object
  `{"stage": "command", "name": "format", "run": "bun run format"}`. Stages run in order per
  attempt; `route` before `context` before `work` is a convention the defaults follow, not a rule
  the engine enforces. Registering a stage in TypeScript (`registerStage`) makes it available by
  name to a repository's own config.
- **`human`**: `none` (the default — `sgx-owner` answers and the assumption is logged), `gates`
  (questions and outward work wait in the inbox; other tasks keep running), `all` (every task stops
  at its first question).

## Which model does what

Every call names a **role** (`worker`, `plan`, `review`, `owner`) and, for a worker, a **tier**
(`light`, `standard`, `deep`) and the **task kind**. A target is resolved from those, one field at
a time:

```text
agents.<role>  →  tiers.<tier>  →  tiers.<tier>.kinds.<kind>  →  environment  →  flow step  →  flags
```

Later wins **per field**, which is the part that matters: a tier can raise the model without
disturbing the provider a role chose, and `--model` changes one run without editing anything.

```json
{
  "agents": {
    "worker": { "provider": "fx" },
    "review": { "provider": "claude", "model": "opus" },
    "plan":   { "provider": "claude", "effort": "high" }
  },
  "tiers": {
    "light":    { "effort": "low" },
    "standard": { "effort": "medium", "kinds": { "docs": { "provider": "codex", "model": "gpt-5.6-sol" } } },
    "deep":     { "provider": "claude", "model": "opus", "effort": "high", "budgetUsd": 6 }
  }
}
```

- **Roles** say what a kind of work is for; **tiers** say what escalation costs; **`kinds`** is the
  one exception a repository keeps making ("docs go to the cheap model, even at `standard`").
- **A flow step may name its own**: `{"stage": "work", "model": "opus", "effort": "high"}` binds to
  that step alone — a `loop` whose last round is a stronger model, for instance.
- **Environment**: `SGX_PROVIDER`, `SGX_MODEL`, `SGX_EFFORT`, `SGX_BUDGET_USD`.
- **Flags**: `--provider`, `--model`, `--budget`, for one run.

An unset field stays unset, and jev then routes it deterministically by capability. Exact model and
effort are **sent or rejected, never quietly lowered**; a provider that advertises no effort levels
(fx) is sent none at all. Discovery, routing and fallback remain jev's `.jev/providers.json` — the
harness never invents a second registry beside it.

`sgx build agents` prints the resolution with its provenance, so "why is this run using opus" is
read rather than guessed:

```text
                      provider            model                 effort            budget

  workers
  light               fx (role)           —                     low (tier)        —
  standard            fx (role)           —                     medium (tier)     —
  standard · docs     codex (kind)        gpt-5.6-sol (kind)    medium (tier)     —
  deep                claude (tier)       opus (tier)           high (tier)       $6 (tier)

  other roles
  plan                —                   —                     —                 —
  review              claude (role)       opus (role)           —                 —
```

Only the kinds that actually differ from their tier are listed. `sgx loop doctor` answers the other
half — which providers are installed, authenticated, what they bill, and which one a worker request
would resolve to right now.

## The task graph

A task is:

```ts
{ id, title, kind: "code"|"test"|"docs"|"setup"|"feature", brief,
  target?: "@handle" | "path#name", files?: string[], deps?: string[],
  checks?: string[], acceptance?: string }
```

`plan` produces it from the brief with the `plan` agent, through jev's provider spine, as one
structured request against a schema — invalid graphs (unknown dep, cycle, empty id) are rejected
rather than repaired. `--tasks <file>` skips the planner: `<ref> :: <symptom>` lines are
`sgx loop tasks`'s format and still parse.

**Scheduling is a fact, not a judgement.** A task's footprint is its declared files, its target's
file, the tests that cover it, and `impact() ∩ cochangeOf()` — the dependants history says change
*with* it. Tasks whose footprints intersect are serialized; `deps` serialize too. Everything else
runs in parallel up to `parallel`. This is `docs/fx-harness.md` §5's overlap test, applied to a
graph of tasks rather than a flat list.

## Autonomy: who answers a question

The whole point of `human: "none"` is that a run finishes. When `sgx-finish` says `ask-owner`:

1. `sgx-owner` (a typed policy) asks two questions of the question itself — *is this a decision
   only the product's owner can make?* and *would acting on an assumption here be hard to undo?*
2. **No** to both, *and* `agents.owner` names who stands in: that agent answers from the brief, the
   task and the graph's facts, the answer is appended to the next attempt's brief, and the
   assumption is written to the inbox. The run continues. Answering costs a provider call, so a
   repository that has not named an owner agent gets the question in the inbox instead of a
   surprise on its bill.
3. **Yes** to either, or `human` is not `none`: the question goes to the inbox and the task waits.
   Other tasks keep running. `sgx build inbox` lists them; `sgx build answer <id> "<text>"` feeds
   one back and the run resumes it.

Outward work — deploying, publishing, spending, messaging real people — is always a person's. That
is `sgx-route`'s `outward` question, unchanged, and it escalates before a worker is ever called.

## State, cost and resumption

```text
.sgx/harness/<run-id>/state.json   tasks, attempts, stages, decisions, branches
.sgx/harness/<run-id>/log.jsonl    every stage transition, with timings
.sgx/harness/<run-id>/inbox.jsonl  questions, answers, automatic assumptions
.sgx/harness/<run-id>/live/<task>-<attempt>.jsonl  each attempt's stream: {t, kind, text/tool/args}
.sgx/harness/<run-id>/shots/       screenshots from a `shots` check or the UI
.sgx/work.jsonl                    one line per worker run (shared with `sgx loop`)
```

`state.json` is written after every task and `log.jsonl` after every stage, so
`sgx build --resume <run-id>` restarts with accepted
tasks skipped and the failed one on its next attempt. Worker calls stay claimed in jev's journal by
`<task>:<commit>:<attempt>`, so a resumed attempt is never paid for twice.

`sgx ui` shows all of it at `/runs` (docs/ui-runs.md). A `shots` check (`{"kind": "shots", "url": "http://localhost:5173", "optional": true}`) screenshots the app with playwright-core and the system Chrome and fails on console errors; without playwright-core it is skipped. `preview` (`{url | port | command | dir}`) tells the run page what to show in its iframe.

Spend is reported in three buckets that are never summed: reported USD, subscription calls,
unreported calls. `sgx loop doctor` already reads them, and `sgx build` writes the same records.

## Composing flows: sub-flows, sub-loops, sub-tasks

A flow is a list, and three stages take lists — so a flow is composable out of flows. All three
share the task's context: one worktree, one brief, one set of checks, so nothing is re-packed and
what an inner stage measures is what an outer one reads.

```json
{
  "flow": ["route", "context", { "stage": "flow", "use": "build" }, "finish", "commit"],
  "flows": {
    "build":   [{ "stage": "loop", "use": "attempt", "max": 3 }],
    "attempt": ["work", { "stage": "command", "run": "bun run format" }, "verify"]
  }
}
```

- **`flow`** runs a named flow (`use`) or an inline one (`steps`). Naming a flow that does not
  exist stops the task rather than skipping a stretch of the pipeline silently.
- **`loop`** is a *sub-loop*: it repeats its flow until the checks pass, up to `max` (3 by default).
  Cheaper than an attempt — no new brief, no new route — for a generator, a formatter or a
  migration step that converges. Out of rounds is an ordinary failed attempt.
- **`spawn`** runs sub-tasks inside one task: each has its own id, brief and acceptance, each is
  worked and checked on its own, and the parent's single commit carries all of them. A sub-task
  that fails ends the parent's attempt.

Nesting is capped at six deep. Repeated work inside one attempt gets its own idempotency claim, so
a sub-loop's second round is a second edit rather than a replay of the first.

## Plugins: writing a `jev-ship` or a `jev-port`

`jev-ship` is a *shape* and `jev-port` is a *pipeline around* that shape. Neither needs another
engine, so a plugin adds exactly four things:

```ts
import { definePlugin } from "sgx/harness/plugin.ts";

export default definePlugin({
  name: "acme",
  stages:   [{ name: "stamp", async run(ctx) { /* … */ return { status: "ok" }; } }],
  presets:  { acme: { description: "…", config: { flow: ["stamp", "context", "work", "verify", "finish", "commit"] } } },
  planners: { acme: (ctx) => tasksFromTheGraph(ctx.graph) },
  prepare(ctx) { /* survey, record; may return { tasks } */ },
  report(ctx, summary) { return "what the run proved"; },
});
```

```json
{ "plugins": ["./sgx.plugin.ts"], "preset": "acme", "planner": "acme" }
```

- **stages** are registered as the plugin loads, so any flow may name one.
- **presets** are *defaults*: `.sgx/harness.json` and the command line both beat them, which is
  what makes `--preset ship` safe to try on a repository that has its own settings.
- **planners** replace the model that writes the task graph. This is where the argument lives: a
  planner that reads the graph costs nothing and is reproducible.
- **`prepare` / `report`** are run-level, with a directory of their own under
  `.sgx/harness/<run>/<plugin>/` — jev-port's SURVEY and REPORT, without a second loop.

Two ship with sgx. `sgx build presets` lists them:

| preset | what it is |
| --- | --- |
| `ship` | jev-ship's flow, with `review` before the decision |
| `fix` | the defect loop — `sgx loop` is this preset with one task |
| `port` | jev-port's build: one task per file in scope, in dependency order |
| `bun-app` | one line to a typed Bun + Vite + Drizzle/SQLite app: written scaffold, six tasks |

The `port` plugin is the demonstration. `jev-port` asks an agent what to port and in what order;
sgx knows already. `survey()` reads the files in scope, what covers each, and which of them call
which; the planner emits one task per file, **callee before caller**, each carrying its own
covering tests as the oracle — which is jev-port's premise (*the original's recorded behaviour is
the oracle*) against a repository sgx has already read. Zero tokens for the whole plan:

```text
$ sgx build "port these to a pure style" --preset port --files "src/loop/bisect.ts" --files "src/loop/probes.ts" --plan
2 tasks, 2 at a time

port-src-loop-bisect-ts  port src/loop/bisect.ts
    feature  src/loop/bisect.ts, src/loop/bisect.test.ts, …
port-src-loop-probes-ts  port src/loop/probes.ts
    after port-src-loop-bisect-ts
```

### `bun-app`: a prompt, turned into a plugin

The thing people paste into an agent to build a small app is three hundred words of stack rules,
file layout, design bar and "verify it yourself" — and the agent improvises the scaffold, forgets
half the standards by the third file, and reports a success it never saw. Every part of that has a
better home:

| in the prompt | in the plugin |
| --- | --- |
| stack rules | a scaffold that is **written, not generated** — eleven files, identical every run, no worker, no tokens |
| file layout | the task graph: `scaffold → schema → server → ui → style`, `readme`, each owning its files |
| the standards | sliced per task — the server task is never sent the design bar, the style task never the validation rules |
| "verify it yourself" | `typecheck`, `build` and `tests` checks the orchestrator runs; the worker cannot claim past them |
| "ask at most one question" | `human: "none"` plus `sgx-owner` |

```sh
sgx build "a notes app with tags" --preset bun-app
```

Stack: Bun + `Bun.serve`, Vite, Drizzle over `bun:sqlite`, plain HTML/CSS and TypeScript modules.
Type safety is structural rather than exhorted — `src/db/schema.ts` is the only place a shape is
written, rows come from `InferSelectModel`, `src/shared/api.ts` is the one contract both sides
import, and `tsc --noEmit` is a check rather than an instruction.

**The shell is verified, not assumed.** Running it end to end is what found the three things no
reading would have: `@types/bun` is needed for `bun:sqlite` to type-check at all, `skipLibCheck`
is needed because Drizzle's and Vite's own declarations disagree about `ImportMeta`, and
`better-sqlite3` is needed because `drizzle-kit` does not use `bun:sqlite`. With those, a fresh
scaffold installs, type-checks, builds, migrates and answers a request before a worker has written
a line.

## The commands

```sh
sgx build "what to build"              # plan, schedule, work, verify, commit
sgx build "…" --plan                   # the schedule only; no worker is called
sgx build "…" --dry-run                # every task's brief; no worker is called
sgx build --tasks tasks.txt            # skip the planner (`<ref> :: <what to do>`, or JSON)
sgx build "…" --preset ship                # a named flow + checks to start from
sgx build "…" --preset port --files "src/parse/**"
sgx build agents                       # who serves each role and tier, and which layer decided
sgx build presets                      # the presets and plugins this build knows
sgx build "…" --parallel 3 --attempts 2 --human gates --provider fx --budget 2
sgx build runs                         # the runs on disk
sgx build inbox [<run>]                # the questions, and how each was settled
sgx build answer <id> "<answer>"       # then: sgx build --resume <run>
sgx build init                         # write .sgx/harness.json with the defaults
```

`sgx loop <symptom>` is unchanged, and is now this engine with one task and one extra stage: its
flow is `route → hunt → context → work → verify → finish → commit`.

## What it does not do

- It does not merge into `main`, push, or deploy. The run branch is the deliverable.
- The overlap test is file-level, deliberately: two tasks in one file serialize even when they touch
  different functions, because a worker may reformat around what it edits.
- A planner is a model, so a bad plan is possible. `--plan` prints the graph and calls no worker;
  that is the cheap review, and `--tasks` is the way to skip the planner entirely.
- Checks are commands in your repository. The harness runs them; it does not sandbox them.

## Greenfield runs

`sgx build "<brief>" --preset bun-app` is asked to produce a *new* app. Run inside an existing
repository it used to cut its worktree from `HEAD`, so the scaffold landed on top of that
repository's own files: `writeScaffold` skipped `package.json` and `tsconfig.json` because sgx's
already existed, `bun install` then resolved sgx's manifest, and no acceptance could ever be true.

A preset declares `greenfield: true` when its tasks build a project rather than change one. The run
then bases its branch on an **empty root commit** created in the repository (`git hash-object -t
tree` of nothing, `git commit-tree` with no parent) instead of `HEAD`. Every task worktree is cut
from that, so:

- the worktree is empty — the scaffold writes all of its files, including `package.json`;
- the checks run against the app's manifest, never the host repository's;
- the work still lives in the host repository's git: `sgx/run-<id>` is a normal branch, `land`
  merges tasks onto it, and `git switch` shows only the new app.

The scaffold stage is the backstop: outside a greenfield run, if its directory already holds a
`package.json`, it stops the task with an explanation rather than interleaving an app into someone's
repository. In a greenfield run the worktree started empty, so a `package.json` there is the run's
own — a retry finds the previous attempt's scaffold and carries on instead of stopping on itself.

What else a greenfield run changes, each found by a run that stopped on it:

- **drift is skipped.** The graph indexes the host repository, not the new app, so a drift count
  would measure whatever is happening in the host's working tree. An *optional* drift check never
  gates `sgx-finish` in any run: it is reported, not counted.
- **the scaffold task checks `typecheck`.** `setup` is no check's kind, so without a named check
  only the optional drift check applied, nothing counted, and the task could never pass.
- **only named plugins run their hooks.** Every built-in is loaded for its stages, presets and
  planners, but `prepare` and `report` run only for the plugins in `plugins` — a `bun-app` run no
  longer runs `port`'s survey and coverage report over the host repository.
- **`sgx-finish` knows what the task owns.** Its `unfinished` judge is given the task's files, so a
  schema worker noting that the server has no routes yet is not judged to have left work undone. A
  retry over checks that all passed tells the next worker why it was not accepted, instead of
  handing it passing output framed as a failure report.
- **`sgx-finish` gives each refusal its own reason and keeps work that passed.** A blocked worker
  and an `unfinished` judgement no longer share the fallback "work left undone". On the last
  attempt, passing checks refused only on judgement go to `owner-review`: straight to the inbox
  with the worker's summary, never the owner proxy, and the branch is kept with a `wip:` commit (a
  give-up with passing checks keeps it too). Each attempt's summary, verdict and the judge's
  probabilities are recorded in `state.json` (`runs.<id>.finishes`) and the `finish` log event.

## Profiles

A **preset** says *how* a run works — the flow, the checks, the planner. A **profile** says *who
does the work*: which provider, model and effort each role and tier asks for. The two are
orthogonal, so `--preset ship --profile codex` is a sentence rather than a special case.

A profile is nothing but `agents` and `tiers`, the two keys `target.ts` already resolves. It adds
no registry: jev still owns discovery (`.jev/providers.json`), and a profile that names a provider
jev has no command for fails there, loudly, as it should.

```text
$ sgx build "…" --profile cross          # claude writes, codex reviews
$ SGX_PROFILE=frugal sgx build "…"       # the cheap tier does the routine work
```

Built-ins (`src/harness/profiles.ts`):

| profile | who does what |
| --- | --- |
| `claude` | claude everywhere, low/medium/high by tier |
| `codex` | codex everywhere, deep at `xhigh` |
| `fx` | fx everywhere; fx advertises no effort, so the tier's effort is dropped for it |
| `opencode` | opencode everywhere — the provider's own model choice stands |
| `glm` | glm everywhere, for a GLM-backed CLI declared in `.jev/providers.json` |
| `mixed` | claude plans and writes, codex takes the deep tier, fx takes the light one |
| `cross` | claude writes, codex reviews — the reviewer is never the author |
| `cheap` | claude on a budget: sonnet low/medium for routine tiers, opus medium for deep and the plan |
| `frugal` | opencode does light and standard work, claude only the deep tier |

Precedence is unchanged and still one field at a time: a profile sits *under* the repository's own
`agents`/`tiers`, which sit under the environment and the flags. The command line wins, always.

A repository adds its own under `profiles` in `sgx.harness.json`, in exactly the same shape, and a
name it defines replaces a built-in of that name:

```json
{
  "profile": "house",
  "profiles": {
    "house": {
      "description": "glm for the routine, claude for the hard parts",
      "agents": { "plan": { "provider": "claude" }, "review": { "provider": "codex" } },
      "tiers": { "light": { "provider": "glm" }, "standard": { "provider": "glm" }, "deep": { "provider": "claude", "effort": "high" } }
    }
  }
}
```

`sgx build profiles` lists them; `sgx build agents --profile <name>` shows the resulting table,
with the profile named in its footer. A profile is folded into `agents` and `tiers` before anything
resolves, so each field still reports the layer — `role`, `tier`, `kind`, `env`, `flag` — that the
table has always reported.

One detail earns its own line: `null` is a value. `"effort": null` asks for *no* effort and clears
whatever the layer underneath asked for, which is how the `fx`, `opencode` and `glm` profiles work
— jev refuses an effort a provider does not advertise rather than approximating it, so a tier's
`high` has to be removable, not merely overridable.
