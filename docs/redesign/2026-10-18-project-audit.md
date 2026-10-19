# What sgx has, and what the redesign must change

## Finding

SGX already combines a spatial map, keyboard navigation, scoped agent conversations, live activity, branching investigations, source inspection and history. These are product strengths to extend. The first recommendation underweighted those capabilities and produced a dashboard the user rejected. The revised design keeps the spatial workspace as the organizing surface.

The substantive gaps are durable concurrent run identity, acknowledged request delivery, source-bound verification, maintained knowledge and authenticated collaboration. The navigation also needs a common persistent scope across its analytical views. These gaps justify new contracts and data models; they do not justify discarding the existing interaction depth.

This is an architecture and product audit, not a claim to have inspected every line or completed a security review. It covers every top-level source subsystem, selected critical implementations and tests, the running browser experience, evaluation history, and current integration research.

## Evidence boundary

Inspected on 2026-10-18, at `d47c9e3`, with existing uncommitted edits in README, lockfile, package manifest, map/plugin docs, mod launcher, UI server, patches, and launcher tests. Those edits were present before the study. The study adds only `docs/redesign/` files.

The inventory contained 314 files under `src/`; the UI subtree had 73 files and approximately 10,738 lines across TS, TSX, CSS and HTML, including tests. The initial browser snapshot reported 488 indexed files, 4,055 symbols, 24,661 edges, and 75 of 116 test files linked. These are observations of this checkout, not scalability results. Index totals can change as this study adds documentation.

Browser routes inspected successfully: overview, map, search, concepts, workspace, usage and context. Navigation to Flow timed out in the browser harness; its source and layout tests were inspected, but its rendered behavior was not verified. No paid enrichment was triggered and no agent control action was submitted.

## Code intelligence

| Area | Existing behavior and evidence | Redesign implication |
|---|---|---|
| Parsing and indexing | [Parser registry](../../src/parse/registry.ts), [extractors](../../src/parse/extract), [indexer](../../src/index/indexer.ts), [resolver](../../src/index/resolve.ts), and [framework detection](../../src/flavors) provide language-specific symbols, imports, framework roles, incremental hashes and change epochs. | Retain and test as a separate evidence engine. Publish parser coverage and unresolved relationships. A static call edge is evidence of a possible dependency, not proof of runtime execution. |
| Retrieval and rendering | [Context packer](../../src/context/pack.ts) ranks graph neighborhoods and spends a token budget across source fidelity levels; [renderers](../../src/render) produce compact output; [ledger](../../src/watch/ledger.ts) avoids repeating unchanged bodies. | Retain algorithms behind task-oriented retrieval. Repetition suppression needs an explicit consumer context, especially after compaction or switching agents. Do not make humans learn L0–L3. |
| Exact lookup | [Lookup protocol](../../src/lookup/protocol.ts) includes snapshot, status, coverage and truncation; [materialization](../../src/lookup/materialize.ts) rejects mismatched snapshots. | This is the strongest precedent for the new public contract. Extend it to decisions, knowledge and verification evidence. |
| Change impact and validation | [Impact](../../src/analysis/impact.ts), [checks](../../src/analysis/check.ts), and [verification](../../src/analysis/verify.ts) find callers, covering tests, co-change partners and governing documents. | Preserve evidence paths and distinguish static impact, historical association and runtime observations. Avoid displaying ranking/confidence scores as probabilities of failure. |
| Git and external context | [Git history](../../src/git), [GitHub provider contract](../../src/github/types.ts), and [remote sources](../../src/sources) add commits, ownership, PR/check information and mirrored documents. | Attach these to a work item or knowledge question. GitHub owns its PR/check facts; an sgx copy has retrieval time, revision and refresh status. |

One identity limitation matters for durable knowledge: [handles](../../src/index/handles.ts) are derived from path, qualified name, kind and overload. They survive body edits; they are not universal identities across renames, repositories and snapshots. [Index tests](../../src/index/index.test.ts) explicitly test a rename producing a new handle and a verbatim move being recorded. Durable anchors need repository and revision identities plus explicit resolution history.

## Knowledge and memory

| Area | Existing behavior and evidence | Redesign implication |
|---|---|---|
| Concepts | [Vocabulary and judgments](../../src/semantic/store.ts) associate symbols with concepts and confidence, with body hashes for freshness. [Proposals](../../src/semantic/proposals.ts) can promote vocabulary suggestions into config. | Keep semantic retrieval, but give concepts a human-owned definition, responsibilities, invariants, ownership and accepted decisions. A concept should explain a domain behavior, not merely label symbols. |
| Notes and governing docs | [Notes](../../src/watch/notes.ts) preserve text and mark changed/orphaned anchors; [document analysis](../../src/analysis/documents.ts) links declared coverage, links and code fences to code. | Valuable existing provenance. Unify discovery and review across notes and documents without erasing their origins. Changed evidence means review needed, not automatically false. |
| Recall | [Ingest](../../src/recall/ingest.ts) incrementally reads agent transcripts, commits and branches; [redaction](../../src/recall/redact.ts) strips recognized secret patterns and known environment values. | Transcript recall is useful source material, but a past answer is not an accepted team fact. Separate private session history from deliberately shared assertions. Pattern redaction is a mitigation, not a guarantee that arbitrary transcripts are safe to publish. |
| Mind map and decisions | [Map nodes](../../src/map/map.ts) already distinguish topics, decisions, ideas, risks and tasks, with anchors and events. [Policy](../../src/map/policy.ts) supports frozen/ask-first topics, committed map export and Markdown decision records. | Decisions and tasks already exist; the problem is their placement and depth. Promote them into first-class records with actors, revisions, acceptance criteria, evidence, review and supersession. Preserve the map as a primary view, with typed records behind its objects and an outline exposing the same scope. |
| Generated explanations | [Narrator](../../src/semantic/narrator.ts), [summaries](../../src/semantic/summaries.ts), and [judging](../../src/semantic/jev.ts) separate narration from classification and store provenance. | Keep generation optional and provider-independent. Retrieval and authored knowledge must work without enrichment. Generated prose enters as a proposal, with evidence and model attribution. |

The current storage puts derived index data, durable notes and map state in repository SQLite, with project/workspace maps in a separate registry. [Graph storage](../../src/db/graph.ts), [migrations](../../src/db/migrations.ts), [map schema](../../src/map/schema.ts), and [registry](../../src/workspace/registry.ts) show these lifetimes mixed together. Reindexable data and human decisions should have different durability, backup and deletion contracts.

The current map export helps portability. However, [loadMapFile](../../src/map/policy.ts) imports only into an empty store. It is not a merge protocol for colleagues editing the same evolving knowledge base.

## Agent integration and collaboration

| Area | Existing behavior and evidence | Redesign implication |
|---|---|---|
| MCP and CLI | [MCP tools](../../src/mcp/tools.ts) and [lookup tools](../../src/mcp/lookup-tools.ts) define 21 tool definitions before edit/client filtering. [Server](../../src/mcp/server.ts) primarily returns text, with structured lookup responses. No registered MCP resources or prompts were found there. [CLI](../../src/cli.ts) exposes many of the same library operations. | Keep transport adapters thin. Offer a small typed task interface, linked artifacts and bounded reads; advanced code operations remain discoverable. Tool count alone is not the success metric. |
| Context and session identity | [McpSession](../../src/mcp/session.ts) states that one server process equals one agent session. [Usage](../../src/telemetry) measures tool calls, timings and estimated output volume. | Separate connection, client, actor, run, conversation and work item. Otherwise handoffs, multiplexed transports and concurrent sessions cannot be attributed reliably. Current protocol version qualifications are in the [research](2026-10-18-agent-integration-research.md). |
| Agent-specific wiring | [Claude hooks](../../src/claude/hook.ts), [Codex config](../../src/claude/codex.ts), [OpenCode plugin](../../src/claude/opencode.ts), and [fx wiring](../../src/claude/fx.ts) have different mechanisms and capabilities. | Detect and test capabilities by client version. Writing plausible config does not prove that a real client executes the event. Preserve an honest read-only integration level. |
| Live activity and requests | [AgentStore](../../src/map/agent.ts) stores scope-keyed session/goal JSON and a 200-event feed. Requests are marked done when claimed. [Mod session](../../mod/src/lib/session.ts) tracks turns, subagents and branches. [Live adapter](../../mod/src/features/live.ts) is Claude-specific. | Replace scope-wide session blobs with explicit concurrent runs and an acknowledged request lifecycle. Claiming a request is not completing it. Retain durable work outcomes separately from bounded activity feeds. |
| Shared work | [Workspace federation](../../src/workspace) aggregates local repository graphs and package imports. The [UI server](../../src/ui/server.ts) binds to loopback and validates loopback hosts. The registry has workspaces/projects/repos, but no membership or role model. | Multi-repository support exists; multi-person collaboration requires new authenticated identity, membership, review, synchronization and authorization. This is a new product capability, not a small hosting switch. |

The existing `verifyEdit` considers a result successful when no step failed, even if tests or type-checking were skipped. The map completion gate can allow completion when there are no mapped test files; when it does run tests, it caps the selected files. Those behaviors are visible in [verify.ts](../../src/analysis/verify.ts) and [policy.ts](../../src/map/policy.ts). The redesign should make missing evidence explicit and evaluate work-specific acceptance criteria. A green label must say what was actually checked.

The project has already discovered the cost of aggressive routing. [Transparent-mode history](../transparent.md) records configurations where schemas and refusal/recovery turns made narrow tasks more expensive. On the historical Payload sample, push hooks used 81 turns versus plain's 89; push plus denial guard used 110. These are small, historical experiments under specific models and harnesses, not universal performance claims. The [hard-task table](../ab/2026-09-22-payload-hard.md) also shows equal reported scores with higher total sgx cost. Preserve the evaluation discipline; stop treating percentage of calls captured by sgx as the product outcome.

## Human experience

The [navigation](../../src/ui/web/components/app-shell.tsx) exposes 15 destinations. Overview begins with files, symbols, edges, indexing activity, language counts and fidelity savings. Those measurements are useful diagnostics, but do not answer a new teammate's first questions: what the project does, how its main behavior works, what is changing, or where a decision is needed.

The observed map had 31 direct children at its root, including implementation directories, docs and tooling folders. Its selected root had no explanation or diagram. The page showed old agent history and queued actions that require a connected Claude mod. A user must learn both the map's organization and agent connection state before receiving an explanation. This is a design judgment grounded in the inspected screen, not a completed usability study.

Concepts showed “0 of 2,500 symbols judged” and an enrichment button before useful concept content. The redesigned first experience should use existing docs, entry points and declared ownership immediately, show uncertainty, and allow enrichment later.

Search for `context` mixed implementation symbols, documentation headings, HTML elements and JSON fixture keys. Those are valid matches, but intent-based grouping and default filtering would reduce the work of finding the relevant implementation. Exact source search must remain available.

The current UI already has useful keyboard navigation, theme controls, compact inspect panels, live updates, history, source links, graph expansion and scope controls. These are central to the revised design. The audit did not run a comparative usability study and cannot conclude that fewer routes or fewer controls would improve the product.

## Baseline verification

These commands were executed against the inspected working tree before the full proposal was written. They characterize the existing product; they do not validate a replacement implementation.

| Check | Observed result | Interpretation |
|---|---|---|
| `bun run typecheck` | Exit 0 | Type-check passed. |
| `bun test` | 560 pass, 1 skip, 3 fail across 70 files; 91.08 seconds | Existing suite is not green. The skipped test requires live fx. |
| `bun run eval:context --min-recall 0.8` | Exit 1; 50/68 expected symbol/detail requirements, 18/30 cases fully covered, zero avoid violations | 74% recall misses the study's 80% diagnostic threshold. Current [CI](../../.github/workflows/ci.yml) uses 70%, so this result exceeds that CI threshold. This measures retrieval on the supplied cases, not engineering-task success. |
| Browser and HTTP | UI returned HTTP 200; seven routes inspected as described above | Main app shell and inspected views render. Flow browser navigation remains unverified. |
| Unrun checks | Compiled end-to-end, benchmark and live multi-agent client tests | No product source was changed. No claims about these checks are made. |

### Failures to carry into implementation planning

| Location | Observed failure / cause confidence | Repair direction |
|---|---|---|
| `scripts/site.test.ts:344` | Generated site differs from README's HMR wording. The assertion diff identifies the mismatch. | Regenerate site when implementing/reconciling the existing README edit. |
| `src/claude/transparent.test.ts:107` | Expected `search "validate" · … hits`; subprocess stdout contains only the rewrite notice. Subprocess/root cause was not established in this audit. | Capture exit status and stderr, verify the chosen executable and rewritten command; do not assume a search-index bug. |
| `src/semantic/auto.test.ts:72` | Expected lock acquisition false, received true. Test writes `process.pid + 1` as another holder. A different PID does not establish a live process. | Replace the inferred-live PID with a controlled live child or injected liveness check, then verify lock semantics. This is a test-assumption diagnosis, not a confirmed product lock defect. |

Raw command logs from this session are `/tmp/sgx-redesign-typecheck.log`, `/tmp/sgx-redesign-tests.log`, and `/tmp/sgx-redesign-eval.log`. The durable results are recorded above; temporary logs are not required to read this study.

## Redesign priorities

1. Connect project understanding and agent work through the existing spatial interaction model, with coordinated scope across analytical views.
2. Separate observed evidence, inferred explanations, accepted knowledge and decisions.
3. Make agent runs and human requests explicit, attributable and recoverable across clients.
4. Build shared knowledge and decisions on authenticated collaboration, with one authority for each record.
5. Measure understanding, correct decisions and completed work; retain retrieval and cost metrics as diagnostic evidence.
