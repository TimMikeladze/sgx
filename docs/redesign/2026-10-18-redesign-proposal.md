# SGX: understand the project and the work changing it

## Revised recommendation

The first screen must answer two questions together: what does this project do, and what are its agents doing that needs my attention? The user explicitly chose both priorities. Present a plain-language project explanation beside a concise work update naming the agents, intended outcome, current state and pending human decision.

Diagrams explain one question at a time. Their nodes describe operations or responsibilities, their arrows name meaningful relationships or data, and selecting a step explains its input, behavior and output. Source names, exact excerpts and technical alternatives are available on demand. Users should not have to decode a mixed graph of files, concepts, runs and decisions before understanding the project.

The initial dashboard discarded too much depth. The subsequent broad canvas retained that depth but was still confusing to the user. This revision changes the entry experience while retaining the spatial workspace for deeper inspection. Browser checks do not establish that the revised design is understandable or accepted.

Open the [guided prototype](prototype.html) for the current direction. It demonstrates project understanding and a task-oriented agent view. The [earlier spatial study](spatial-prototype.html) remains available as a separate deep-inspection example; its state is independent. The [guided brief](2026-10-18-guided-understanding.md) records the new design and the user's priorities. The [validation report](2026-10-18-validation.md) identifies what was checked.

Full creative freedom and zero compatibility requirements permit new records, contracts and navigation. Existing analytical depth remains valuable: map exploration, exact source inspection, scoped conversations, branching investigations, history, context packing and cross-repository analysis should become accessible from understandable project questions and work outcomes.

## Progressive access to project detail

A workspace contains projects, repositories and saved working spaces. A working space holds a question or outcome, the relevant graph scope, a layout, selections and connected runs. Opening a decision or source reference changes the inspector rather than discarding the surrounding work. A saved space can be private or shared; personal viewport and selection state remain personal unless explicitly presenting.

A question-driven explanation is the entry surface. Its diagram has a readable text equivalent and source evidence. The full canvas, outline and search expose deeper relationships when the user needs them. Its objects have different meanings: project areas, behavior concepts, source artifacts, work objectives, runs, claims and decisions. Links distinguish structural dependencies, implementation anchors, observed runtime relationships, evidence support and human-authored constraints. A static call edge does not imply runtime execution.

The selected scope coordinates five parts of the interface:

| Surface | Behavior |
|---|---|
| Project outline and search | Navigate concepts, files, symbols, decisions and runs. Search groups results by intent and can reveal a relationship path. |
| Spatial canvas | Pan, zoom, fit, fold, expand and pin objects. Change lenses without losing position or context. Select several objects to construct a bounded brief. |
| Contextual inspector | Read explanations, exact source, diffs, tests, governing decisions and discussion for the current selection. Pin a second inspector for comparisons. |
| Run lanes and history | See each agent's scope, native session, worktree, observed action and delivery state. Scrub historical events without confusing them with current state. |
| Context composer | Ask about the selection, steer a named run, or create a separate investigation. Keep the scope and recipient visible before sending. |

On first open, show an architecture space assembled from README, manifests, entry points, source structure and accepted documents. When only directory structure is known, show it as source structure. Proposed behavior concepts remain labeled proposals. Useful navigation must work without enrichment or a model key.

### Semantic zoom and coordinated views

At project scale, show responsibilities, governing decisions and active work. At behavior scale, show implementation paths, cross-area relationships and agent focus. At source scale, reveal symbols, changed lines and covering tests. Expansion is explicit and bounded; the system reports hidden or unresolved relationships. Positions remain stable across ordinary updates so the user can build familiarity with the project.

Architecture, Changes and Knowledge are the initial lenses. They change emphasis and available detail, not the underlying identities. Additional lenses expose ownership, risk, coverage and activity when supported by evidence. A lens can dim unrelated objects while keeping them available; an explicit filter can hide them. These are different actions.

Large dependency or flow investigations can open a linked canvas view, preserving selected objects and snapshot scope. A flow diagram distinguishes a static possible path from an observed trace. A diff lens compares exact source snapshots and displays changes to concepts and accepted constraints alongside changed files.

The guided prototype has three source-grounded project questions with four operations each. It hides implementation names until requested and embeds exact evidence for each operation. The retained spatial study implements ten curated objects, pan/zoom, multi-selection, lenses, minimap, detail levels and search. Neither implements automatic layout, arbitrary repository traversal or inferred runtime traces.

### Preserve the existing depth

The number of current routes is not proof that the product is too complex. The issue to investigate is repeated context reconstruction across those routes. Reorganize access around a persistent selection; keep the analytical operations available.

| Existing capability | Place in the revised workspace |
|---|---|
| Map, graph, flow and hierarchy layouts | Coordinated canvas views with saved scope and explicit expansion |
| Search, symbols, files and modules | Unified search, outline and source inspector with exact-source access |
| Hotspots, coverage, ownership and usage | Evidence-backed lenses and scoped analysis panels; runtime diagnostics remain accessible |
| Context packing and concepts | A context inspector that shows selected evidence, budget, omissions, accepted constraints and generated proposals |
| Git, pull requests and multi-repository workspaces | Snapshot/checkout scope, change lens and provider-linked review inspection |
| Main/side conversations, branches and adoption | Named run lanes, independent investigations, worktree comparison and explicit application of a chosen artifact |
| Decisions, ideas, risks, guards and test gates | Typed objects on the project surface, backed by durable records and exact evidence |
| History, keyboard navigation, fit and follow | Retained navigation tools; history gains event/snapshot provenance and follow remains opt-in |

The current source already supports substantial parts of this interaction model: [MapCanvas](../../src/ui/web/map/MapCanvas.tsx), [Inspector](../../src/ui/web/map/Inspector.tsx), [Composer](../../src/ui/web/map/Composer.tsx), [Timeline](../../src/ui/web/map/Timeline.tsx), and [Overlays](../../src/ui/web/map/Overlays.tsx). Some advanced lenses, multi-agent coordination and replay proposals in [map.md](../map.md) are roadmap items, not shipped behavior.

## Understand what each agent is doing

Each run gets a stable identity, its own lane, a native session link, a checkout/worktree, an intended outcome and an observation-health state. A marker on the canvas indicates the area associated with the last observed action. Reading a file is described as reading, never as understanding. Explanations written by an agent are attributed to that agent; the UI does not claim to reveal hidden reasoning.

Selecting a run shows its brief, accepted constraints, current changes, verification artifacts and unresolved questions. Following moves the viewport only while enabled. A user who pans away exits follow, and a later update must not pull them back unexpectedly. Worktree ownership and advisory source claims can identify overlapping work; the UI distinguishes a possible conflict from a proven merge conflict.

A main instruction has a recipient and delivery lifecycle. A side question creates a separate read-only investigation by default, with a frozen context manifest and its own budget. Promoting it to a code-producing branch is an explicit operation on a capable adapter. The parent run keeps its original scope until the user chooses to bring findings or an artifact back.

Run summaries show last observed time, pending requests and missing evidence rather than an invented progress percentage. Plans can report completed explicit steps, but tool-call count is not completion. Pause and cancel show “requested” until the runtime confirms the transition. Unsupported controls explain the capability boundary and offer a portable brief or native-session link.

The guided prototype summarizes two simulated agents in plain language and states that the proposed change has not been applied or tested. The retained spatial study shows lanes, markers, follow and scoped requests. Neither connects to a runtime. In production, these states must come from reconciled adapter observations.

## Compare alternatives in context

An engineering decision starts as a question attached to affected concepts and source areas. Its alternatives may be arguments, diagrams, experiments or code branches. They are not required to produce code before the team can compare them.

Each alternative carries its assumptions, expected consequences, affected scope and evidence. Branch comparison places diagrams, changed source and validation beside the same decision criteria. Mark an estimate as an estimate, a measured result as a measurement, and an unknown as unknown. Do not manufacture a numerical score to rank architecture choices.

An investigation can fork into isolated runs/worktrees. The comparison view shows the shared base and each branch's divergence, covering tests, missing checks, relevant accepted constraints and cross-repository effects. A chosen branch becomes a candidate artifact for application; accepting its rationale is separate from applying code or merging a PR. Applying must recheck the current base and expose conflicts rather than silently replaying stale edits.

Comments attach to the option, assertion, source range or evidence being discussed. A reviewer accepts an exact decision revision with a rationale and revisit condition. Acceptance records a constraint in project knowledge and makes it available to future agent briefs. Editing an accepted proposal creates a new revision; it does not silently rewrite history.

The guided prototype asks when an instruction may be retried after a disconnect, explains the risk of repeating an action, and records the choice as a local project constraint. The retained spatial study compares technical delivery alternatives. Neither executes an implementation or establishes that it is correct.

## Maintain knowledge beside its source

A concept has a stable identity, a readable definition, responsibilities, owners, source anchors and governing decisions. Its explanation can cross directories and repositories. A useful concept such as “request lifecycle” connects the user's behavior, delivery implementation, runtime adapter, storage and review criteria.

Assertions within that explanation have independent review and evidence state. Review is `proposed`, `accepted`, `rejected` or `superseded`. Evidence is `current`, `changed`, `missing`, `conflicting` or `unknown`. An accepted assertion can need review after a source change. A freshly generated explanation remains unaccepted until reviewed.

When a supporting symbol changes, show the affected assertion with the relevant diff. Preserve its previous evidence and acceptance history. Do not invalidate every assertion in a changed file if only one supporting symbol changed. An ambiguous rename leaves an unresolved historical anchor; it must not silently attach to a plausible replacement.

Knowledge lives in authored documents and durable assertions, connected by provenance. Generated prose enters as a proposal. Transcript recall can support an investigation but is not accepted team knowledge. A source index can be rebuilt without deleting decisions, explanations or review history.

The guided prototype records a decision locally and embeds source evidence for its explanations. The spatial study additionally demonstrates a source change flagging knowledge for review without erasing acceptance. Neither is an implemented knowledge store.

## Work together without losing individual context

Shared project records include decisions, assertions, work objectives, comments, artifacts and review state. A teammate can open a reference to the same object and source revision. Presence indicates where someone is working when they opt to share it; their viewport and selection are not broadcast as global state by default.

Agents appear as attributable principals with bounded capabilities. Each human or agent change records its author and expected revision. Simultaneous proposals remain distinct, and accepting a stale revision fails with the intervening change visible. Multi-repository context carries an explicit snapshot manifest and missing-repository coverage.

A handoff is a scoped artifact containing the intended outcome, exact source state, accepted constraints, attempts, changes, checks and remaining questions. It can be given to another runtime without copying a full transcript. The receiving run records reconciliation with its current checkout before treating the brief as current.

Authentication, audience filtering, authority, offline reconciliation and revocation are specified below. The prototype has illustrative discussion and browser-local comments; its avatar icons are not proof of shared presence or synchronization.

## End-to-end journeys

| Journey | Connected sequence | Proof required before release |
|---|---|---|
| Understand a project | Open architecture space → choose a behavior → reveal implementation and governing knowledge → inspect exact evidence | A new teammate explains the behavior and finds supporting source without an assisted tour |
| Direct agent work | Select an outcome and scope → attach a run → follow meaningful activity → inspect a change and missing checks | Distinct concurrent runs, acknowledged delivery and recovery across disconnects |
| Explore a design choice | Create a decision on the map → investigate alternatives independently → compare effects and evidence → accept a revision | Traceable rationale, tested branch isolation and explicit distinction between acceptance and code application |
| Continue with another agent | Open a run → prepare a scoped handoff → reconcile source state → attach a new run | Accepted constraints and outstanding work survive the provider switch |
| Keep understanding current | Detect changed evidence → open affected assertion beside its source diff → review or supersede → refresh future briefs | Correct invalidation without erasing acceptance or changing unrelated knowledge |

## Domain model

Avoid one universal “node” table carrying every behavior. Use relational records with typed links; materialize graph views when useful.

| Record family | Meaning | Essential identity and invariants |
|---|---|---|
| Workspace, Project, Repository, Checkout, Snapshot | Permission scope, software scope and exact source state | Repository identity is independent of clone path; snapshot includes base commit and content hashes for dirty/untracked files; multi-repo scope is an explicit vector of snapshots |
| WorkItem, Run, WorkRequest, Event | Intended outcome, execution attempts and communication | Work survives runs; each run has runtime/native IDs and parent run; actors are separate from sessions; delivery is deduplicated |
| Evidence, Artifact, Validation | Observations and reproducible outputs | Immutable source/command identity, snapshot, collector, timestamps, visibility and coverage; test results belong to the artifact digest tested |
| Concept, Assertion, KnowledgeRevision | Vocabulary and maintained explanations | Stable IDs, versioned text, typed support/contradiction links, independent review/freshness state, owner and derivation |
| Decision, Option, Review, Comment, Membership | Team reasoning and authority | Acceptance targets an exact version; authorization is checked server-side; comments and supersession are durable and attributable |

Relationships include `changes`, `implements`, `depends_on`, `supports`, `contradicts`, `governed_by`, `supersedes` and `derived_from`. Relationship type and evidence origin are explicit. Cross-repository API/data/event relationships can be declared or imported from contracts; they must not be invented from package-name matching.

### Work and execution states

Work progresses through `draft → ready → active → review → accepted`, with `blocked` and `cancelled` alternatives. Changes requested return review to active. Work acceptance checks declared criteria, not only that the last run ended. A new revision reopens review as necessary.

Runs use `queued`, `running`, `waiting_input`, `completed`, `failed`, `cancelled`. Observation health is separate: `connected`, `delayed`, `lost`, `unknown`. A run can have last-known status running while observation is lost. Do not convert a missing heartbeat into completion or failure. When authoritative runtime state is unavailable, show last observation and uncertainty.

Requests use `queued → claimed → acknowledged → applied`, with `failed`, `cancelled` and `expired` alternatives. Claiming uses a renewable lease. Retrying ingestion uses a request idempotency key. For external commands where exactly-once execution cannot be established, reconcile native IDs and show an uncertain outcome before any re-execution.

### Evidence and validity

Illustrative record, not an existing API:

```ts
type Evidence = {
  id: string;
  projectId: string;
  kind: "source" | "command" | "ci" | "document" | "human_observation";
  source: { uri: string; revision: string; contentHash: string; locator?: string };
  snapshots: { repositoryId: string; checkoutId?: string; snapshotId: string }[];
  collectorId: string;
  capturedAt: string;
  visibility: "private" | "project";
  coverage: { includes: string[]; excludes: string[]; unknown: string[] };
};
```

This is provenance, not a cryptographic guarantee of truth. A runtime's claimed test result and a result collected by an authorized runner have different origins. Preserve that distinction. Check command argv, working directory, environment profile identifier, exit code, duration, result artifact and exact snapshot; never store credential values as provenance.

For mutable worktrees, verify input hashes before and after collection. If files changed while a check ran, mark the result as inconsistent or tied to its captured inputs. The completion evaluator returns `satisfied`, `failed`, `missing`, `stale`, or `waived` per criterion. A waiver names the authorized person and rationale. It must not turn “tests not run” into “tests passed.”

## Architecture

Use a modular TypeScript application with a local daemon and an optional shared service. Keep one domain contract across SQLite-backed local operation and PostgreSQL-backed shared operation. These are deployment adapters, not two products with divergent semantics. Maintain a small contract suite covering the same operations in both stores.

```mermaid
flowchart TB
  UI[Spatial workspace / outline / scoped inspectors] --> APP[Application modules]
  CLI[CLI and MCP adapter] --> APP
  RT[Runtime adapters] --> ING[Event ingestion and reconciliation]
  ING --> APP
  APP --> KNOW[Knowledge and decisions]
  APP --> WORK[Work and review]
  APP --> CTX[Context assembly]
  CTX --> EVID[Evidence and source index]
  WORK --> EVID
  KNOW --> EVID
  ING --> EVENTS[Durable event log]
  APP --> AUTH[Identity and authorization]
  EVID --> LOCAL[Local source snapshots and derived SQLite index]
  KNOW --> STORE[Local records OR shared PostgreSQL authority]
  WORK --> STORE
  EVENTS --> STORE
```

### Module seams

| Module | Small interface | Behavior hidden behind it |
|---|---|---|
| Evidence | Resolve a reference, capture a snapshot, query impact, read an artifact | Parsers, index updates, file identity, provider fetches, permission filtering and source coverage |
| Knowledge | Read a topic, propose a revision, review a revision, list affected claims | Evidence links, conflict/supersession rules, history and freshness propagation |
| Work | Prepare a brief, attach a run, record an event, request action, evaluate review | Acceptance criteria, lifecycle transitions, deduplication, handoff, runtime reconciliation |
| Context | Answer a bounded question or prepare task context | Lexical/semantic retrieval, graph expansion, budgets, source selection, omission reporting and citations |
| Access | Authenticate a principal and authorize a scoped operation | Workspace roles, repository access, delegated agent capabilities and visibility of derived records |

Adapters for browser HTTP, CLI, MCP, git providers and runtimes call these modules. They do not implement their own completion or permission rules. Avoid a graph database, vector service, microservice mesh or general workflow language until measured constraints require one. Begin with relational records, full-text indexes and the existing graph algorithms. Embeddings are a replaceable retrieval aid, not durable knowledge.

### Authority, offline work and sharing

A private local project stores durable records in a dedicated local database separate from its rebuildable source index. A shared project stores authoritative work, knowledge and decisions in the shared service. Local agents keep source indexes, authorized cached records and a durable outbox. The shared service owns membership and acceptance history; two peers do not both decide which shared revision is current.

Events carry `event_id`, `run_id`, `native_id`, `producer_sequence`, `occurred_at`, `received_at`, optional causal parent and schema version. Uniqueness constraints deduplicate delivery. Sequence gaps are visible; the adapter reconciles with the runtime when possible. Consumers resume using durable cursors, not process memory. High-volume tool details can be compacted under retention policy, but accepted artifacts and decision history have separate retention.

Record mutations carry an expected revision. Conflicting offline edits remain pending proposals on reconnect; no last-writer-wins acceptance. Offline execution can continue within its existing local grant. Shared acceptance waits for the service to validate authority and the current revision. Membership revocation blocks subsequent sync and reads; cached sensitive records are purged when the client learns of revocation. Offline cache retention and credential expiry are explicit project settings.

Source code stays local by default. Shared use offers two clear modes: publish approved evidence excerpts/artifacts, or attach a repository provider/indexing worker with project-approved repository access. A teammate can only retrieve the source that the configured mode makes available. Cross-repository analysis reports missing/offline repositories rather than claiming complete impact.

Markdown/JSON exports are portable snapshots with stable IDs and revisions. They are not a second writable authority. Existing repository documents remain source evidence; changing them enters the same proposal/review flow. Rebuilding the code index must preserve every durable knowledge and work record.

### Team collaboration

Use project roles initially: viewer, contributor, reviewer and administrator. Contributors create work, comments and proposals; reviewers accept knowledge, decisions and work; administrators manage membership and connectors. The local owner has all roles. A human may explicitly delegate a bounded action to an agent principal; the server evaluates that grant at the action, independently of the agent's tool arguments.

Every shared artifact has an audience. Repository-backed content requires both project membership and current source access. Derived explanations inherit the intersection of their evidence audiences, or are rewritten using only evidence the reader may access. Permission filtering precedes search, ranking, snippets, counts and synthesis. A hidden source must not leak through a summary or “related result” label.

Comments, mentions and review assignments appear in an in-app inbox. Notification delivery follows user settings; it is not automatic email or chat posting. Agents propose knowledge by default. Publishing, merging and executing commands remain explicit provider/runtime actions. The product should show those distinctions where users make the choice, without turning ordinary browsing into a permission ceremony.

## Agent interface

Agents should request useful outcomes, not curate UI geometry or memorize routing rules. Five default tools are enough to test the initial contract; split them if evaluation shows argument ambiguity. Typed schemas and reliable error recovery matter more than achieving a particular tool count.

| Proposed tool | Request | Result |
|---|---|---|
| `project_brief` | Project, intended task, optional run, budget | Purpose, accepted constraints, relevant concepts/decisions, evidence links and unknowns |
| `context_get` | Question or source reference, explicit scope/snapshot, budget | Structured evidence, bounded text, coverage, omitted items and continuation references |
| `work_update` | Typed action: prepare, attach, report or handoff; work/run IDs; expected revision where needed | Work state, recorded claims/artifacts, outstanding criteria and acknowledged revision |
| `knowledge_propose` | Typed assertion or decision proposal, evidence, target revision | Pending revision with review/freshness state; never implicit acceptance |
| `work_review` | Work and artifact/snapshot IDs | Criteria verdicts, current checks, missing/stale evidence, review packet reference |

`context_get` reads linked resources for clients without resource support. Optional advanced tools handle exact source search, impact and explicit check execution. `work_review` reads/evaluates evidence; it does not unexpectedly run arbitrary repository scripts. A configured runner executes checks through a distinct authorized operation.

Common envelopes include schema version, explicit project/work/run scope, stable result IDs, source snapshots, evidence references, truncation, freshness, omissions and machine-readable errors. Errors distinguish ambiguous, missing, stale, unauthorized, unavailable and partial results. Empty evidence is a legitimate answer; do not silently replace a weak result with an unrelated popular symbol.

Illustrative exchange:

```json
{
  "tool": "context_get",
  "input": {
    "project_id": "project_demo",
    "work_id": "work_42",
    "run_id": "run_b",
    "question": "What must remain true when an agent reconnects?",
    "budget": 1800
  }
}
```

The result should carry the accepted continuity invariant, the relevant implementation, the prior decision's rationale, covering checks and any source changes since those checks. An agent can open exact evidence rather than trusting a compressed paragraph.

Expose readable resources such as `sgx://projects/{id}/brief`, `sgx://work/{id}`, `sgx://knowledge/{id}` and `sgx://evidence/{id}`. These are application URI proposals. Use supported SDK APIs and negotiated protocol capabilities; do not patch private SDK handler maps. Explicit application IDs align with the current [MCP request model](https://modelcontextprotocol.io/specification/2026-07-28/basic/index); older client transports can adapt to the same application model.

### Integration levels

| Level | What is available | Honest limitation |
|---|---|---|
| Context only | MCP or CLI retrieval, portable briefs, proposal tools | sgx does not know whether unrelated agent actions occurred |
| Observed | Tested hooks or event feeds, changes, tool outcomes and run correlation | Coverage depends on runtime events; no implied steer/interrupt support |
| Controlled | A runtime adapter can start/resume/steer/interrupt and handle supported requests | Controls are enabled only after capability detection and confirmation semantics are tested |

Build context access plus observed Claude Code and Codex integration first. Treat Codex app-server control as an experimental adapter until interoperability and version support are established; the [official documentation](https://learn.chatgpt.com/docs/app-server) currently describes limitations. Retain native event names and IDs alongside normalized events. Add OpenCode based on a tested adapter contract; keep a useful generic MCP path for other hosts.

ACP is appropriate when sgx owns an interactive client for a runtime that supports it. A2A becomes relevant when delegating to independently operated remote agents. Neither is required to ship the core product. The [research report](2026-10-18-agent-integration-research.md) gives the source-backed distinctions.

No default interception of normal grep/read/edit tools. Hooks emit small local events and return promptly; costly analysis runs asynchronously. Context augmentation is bounded, relevant and deduplicated by explicit run/context checkpoint. Lost observation never blocks normal coding. Explicit team policy enforcement, where supported, is separate from retrieval advice.

## Visual and interaction design

Use an explanation and meaningful diagram to establish the project behavior or work outcome before showing the full canvas. Give source, concepts, decisions and agent activity distinguishable shapes or labels; never rely on color alone. Keep uniform outlines and full-surface selections. Quiet panel chrome leaves room for dense source and explanatory text. Reserve monospace for code, paths, timestamps and revisions.

Selection and scope persist across lenses, inspector tabs and comparisons. Offer a keyboard-accessible outline for graph objects, a search palette, explicit focus states, and keyboard shortcuts for frequent operations. User movement cancels follow. Respect reduced motion. History uses an obvious historical state and disables mutations until returning to live.

On narrow screens, start at a readable local graph scale, keep pan/zoom and the minimap, and open the outline or inspector as a sheet. Comparison stacks alternatives while preserving the same criteria. Mobile is for inspection, direction and review; it still exposes the selected source and evidence.

## Build order and release gates

These are delivery slices for the proposed product, not an approved implementation plan or time estimate. Each includes the human path, machine contract and durable records it needs.

| Slice | Deliverable | Exit evidence |
|---|---|---|
| Project understanding | Persistent workspace, outline, semantic graph views, scoped inspectors, evidence and context tools; separate durable data from index | A new teammate can explain a selected behavior and find supporting code; unsupported/empty/offline cases work without a model key |
| Observable work | Work briefs, multiple runs, normalized events, recovery, review packets; Claude/Codex observed adapters | Two concurrent agents remain distinct; restart/reconnect preserves history; UI never turns missing observation into success |
| Shared knowledge and decisions | Shared authority, membership, comments, exact-revision reviews, proposal promotion, exports and stale-evidence queue | Two people review competing revisions; stale acceptance is rejected; access is enforced through search and derived artifacts |
| Handoffs and selective control | Portable handoff, explicit checkpoints, runtime capability controls, cross-repo snapshot manifests and collision notices | Transfer one task between providers without losing constraints; unsupported controls remain honest; conflicting work is detected without pretending to enforce runtime locks |
| Outcome evaluation | Representative task set, usability sessions, live adapter certification and operating telemetry | Demonstrated improvement over plain-agent work and the old UI, with quality, cost and missing-evidence results reported separately |

Retain proven engine code behind the new modules, but avoid compatibility wrappers for obsolete commands or a second legacy navigation. Start new schemas. Offer an explicit one-time exporter/importer for valuable notes and decisions if the owner chooses to bring them forward; this is data preservation, not a requirement to preserve old product behavior. No automatic deletion of the old database.

### Validation scenarios

| Scenario | Required result |
|---|---|
| Snapshot changes after a passing check | Review becomes stale and points to the changed input; historical success remains readable |
| Two runs, duplicated/out-of-order events and reconnect | No cross-run attribution; duplicates are harmless; gaps/uncertainty are visible; no premature completion |
| Two reviewers accept different proposal revisions | Only acceptance of the current authorized revision succeeds; the other reviewer sees the intervening change |
| Unauthorized evidence in a derived answer | Neither source content nor its identifying metadata appears in results, snippets, counts, cached summaries or exports |
| Minimal client, no model key, partial index or offline repo | Core project briefing remains useful; omissions are explicit; normal developer tools continue to work |

### Proposed success measures

Targets below are hypotheses to test, not measured outcomes of this study.

| Outcome | Initial measurement |
|---|---|
| Project comprehension | At least 4 of 5 representative users explain a selected behavior and locate its source within 5 minutes, without assistance |
| Agent supervision | At least 4 of 5 identify what changed, the outstanding check and the next human action within 60 seconds |
| Reliable knowledge | All accepted assertions in the test corpus retain provenance; all deliberately invalidated evidence is flagged without invalidating unrelated claims |
| Better engineering work | Compare correctness and reviewer acceptance on narrow edits, cross-repo changes, prior-decision tasks and agent handoffs; report paired distributions and failures, not just averages |
| Lower interaction burden | Measure manual status updates, repeated context reconstruction, end-to-end latency and total cost; do not optimize returned-token savings at the expense of extra turns |

Run repeated matched tasks across supported runtime versions, clean and dirty snapshots, different repository sizes and partial/offline conditions. Keep quality independent of the model generating the answer: use tests, a fixed rubric and human review where correctness is not executable. Reuse existing A/B infrastructure after auditing its metrics. Reconcile baseline failures before attributing new regressions to the redesign.

## Risks and explicit exclusions

The largest product risk is creating more knowledge maintenance than the team can sustain. Mitigate it with automatic evidence capture, small review queues and high-value accepted assertions, then measure review burden. The largest integration risk is overstating what a client can observe or control; capability tests and uncertainty states are part of the product.

The first release does not replace the code editor, issue tracker, git host or runtime permission system. It does not promise complete static analysis, autonomous architectural authority, automatic import of private transcripts into shared memory, or a live model for every explanation. It provides a consistent place to understand and review work across those systems.

The revised entry experience is available for evaluation in the guided prototype. Browser checks establish that its interactions work; they do not establish that the user accepts its visual direction or that it improves real engineering outcomes. Production implementation remains a separate task.
