# Agent integration research

Build sgx around durable project context, explicit work records, and evidence of what agents did. Expose that model through MCP and connect agent runtimes through adapters. A connection, transcript, or graph node should not be the identity of a piece of work.

Research observed on **2026-10-18**. Protocol dates below identify published revisions, not archived copies of websites. Vendor documentation is the content available on the observation date and can change. “Verified” means supported by a source or local inspection; “recommendation” is a design choice; “forecast” is an inference about future use. No integration described here was exercised against a live model session.

## Decisions that change the redesign

| Finding | Decision for sgx |
| --- | --- |
| Current MCP separates request transport from conversation identity. | Give work, runs, actors, snapshots, and requests explicit IDs. Persist context outside adapter connections. |
| Runtime APIs expose different controls and event detail. | Report adapter capabilities and observation coverage; enable controls only when the runtime supports them. |
| Structured results and addressable resources can expose one project model to agents and people. | Share domain services across UI, CLI, and MCP; return evidence, freshness, and stable references. |
| Agent activity does not establish engineering truth. | Store agent proposals separately from source observations, test results, and accepted decisions. |
| GitHub and runtime vendors already offer session management and review workflows. | Focus differentiation on cross-agent, cross-repository understanding and the reasons behind changes. |

These are recommendations. The supporting facts and limitations follow.

## What the current project already does

Local inspection found useful foundations, alongside assumptions to replace:

- [`src/mcp/session.ts`](../../src/mcp/session.ts) owns a watcher, graph connection, read ledger, change cursor, and generated session IDs in one process. Its comment explicitly equates the MCP process with an agent session. Keep the snapshot and freshness work; move work identity and read history to explicit records.
- [`src/mcp/server.ts`](../../src/mcp/server.ts) registers tools with input schemas, returns `structuredContent` for some results, records usage, and handles tool failures. It does not register resources or output schemas in this file. Tool-list filtering reaches into the SDK's private `_requestHandlers` map. Replace that coupling with supported adapter APIs and capability tests.
- [`src/claude/codex.ts`](../../src/claude/codex.ts) installs TOML hooks and MCP configuration. Current Codex documentation does support these hooks. The problem is treating shared-looking contracts as permanently interchangeable, rather than verifying each runtime version.
- [`docs/guard.md`](../guard.md) documents denial of ordinary code searches and reads to force use of sgx. For the redesign, make context routing advisory by default. A retrieval outage or unsupported language should not prevent an agent from inspecting its workspace. Explicit team policy is a separate feature.
- [`src/claude/trace.ts`](../../src/claude/trace.ts) derives human trace lines from sgx tool results. Those lines can explain sgx activity; they cannot establish the state of the entire agent run.

The installed MCP SDK's `dist/esm/types.js` declares latest protocol version `2025-11-25`; `package.json` requests `@modelcontextprotocol/sdk` `^1.30.0`. This matters: the current server is not claiming to implement the newer protocol. The process/session assumption is a redesign constraint, not proof of a violation of its existing negotiated version.

## MCP: expose context and operations

### Use explicit work and snapshot identity

**Verified:** the `2026-07-28` base specification defines self-contained requests, per-request metadata, and state addressed by explicit identifiers. It says clients may interleave conversations on one transport and should not use a conversation as the lifetime boundary of a stdio process. [MCP base protocol, revision 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/index)

**Recommendation:** accept `workspace_id`, `work_id`, and optional `run_id` on operations that require them. Never infer the actor's authority or conversation from a process ID, client name, repository path, or connection. An adapter can supply trusted runtime correlation, while an unaffiliated MCP client uses explicit application handles. Authorization still validates access to every supplied handle.

Persist the knowledge store independently of MCP servers. A run can reconnect, switch clients, spawn children, or use two tools concurrently without losing its context or contaminating another run's read ledger. Carry immutable repository revision and worktree snapshot identity with evidence. A repository root alone is ambiguous when branches diverge.

### Give tools structured results and resources stable addresses

**Verified:** tools may declare `outputSchema`; when present, the server must provide conforming structured results. `structuredContent` is server-returned data, not a guarantee that model-generated statements are correct. Current tools can return links to resources. [MCP tools, revision 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)

**Verified:** resources provide readable content, parameterized URI templates, and optional change subscriptions. These are negotiated features; their presence does not prove that a particular agent host will display or automatically consume them. [MCP resources, revision 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/server/resources)

**Recommendation:** use resources for stable things a person or agent can revisit, and tools for queries and changes. Suggested application addresses are `sgx://projects/{id}/brief`, `sgx://work/{id}`, `sgx://decisions/{id}`, and `sgx://evidence/{id}`. These URI shapes are a proposal, not an existing standard.

Keep the first discovery surface small: project briefing, evidence search, context assembly, work reporting, and decision proposals. Return selected evidence IDs, source revision, freshness, omissions, and continuation links. Keep advanced graph operations discoverable by task. A rendered summary and the structured payload should describe the same result.

Do not make resource support a prerequisite for basic usability. A client that only uses tools should still be able to retrieve a briefing and follow an evidence link through a read tool. Pin the protocol and SDK actually implemented; “no backwards compatibility” for sgx's data model does not remove the need to interoperate with installed agent hosts.

### Keep long-running work durable beneath protocol tasks

**Verified:** the `2026-07-28` Tasks extension negotiates support per request. A supporting server can return a task handle and expose polling, input updates, and cancellation. The documented lifecycle uses `tasks/get`, `tasks/update`, and `tasks/cancel`; it omits task enumeration and requires authorization on task-related requests. The website has separate versioned and draft pages. The preceding `2025-11-25` experimental lifecycle is different. [Versioned MCP Tasks extension](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks), [MCP release discussion of the lifecycle change](https://blog.modelcontextprotocol.io/posts/2026-07-28-release-candidate/)

**Recommendation:** implement an application job record for indexing, cross-repository impact analysis, and synthesis. Map it to MCP Tasks only when the chosen SDK and client support the negotiated extension. Other adapters can return an application job handle through ordinary tools. A task handle is not itself a worker, retry policy, durable queue, or proof of successful execution.

Track “cancellation requested” until the worker confirms termination. On reconnect, read authoritative job state. A dropped transport is a loss of observation, not evidence that work stopped.

### Separate transport authorization from team authority

**Verified:** the current HTTP authorization specification defines OAuth-based access to protected MCP resources, protected resource metadata, resource indicators, and scope guidance. Stdio integrations are instructed to obtain credentials from their environment instead of using this HTTP authorization flow. [MCP authorization, revision 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)

**Recommendation:** make permissions part of sgx's domain model: read project knowledge, propose changes, accept decisions, start work, and publish results are separate capabilities. A connected agent does not inherit authority to accept its own architectural proposal. An MCP scope is one input to authorization; the server still checks membership, resource visibility, and action policy.

Local operation can use a local daemon and per-installation credentials. A shared service needs authenticated membership and resource-level checks. Preserve attribution for the human who delegated work, the runtime that executed it, and the principal that approved a consequential action. Apply visibility rules before context assembly, including evidence excerpts and derived summaries.

## Runtime adapters: observe first, control when supported

### Codex

**Locally verified:** `codex --version` returned `codex-cli 0.163.0`. `codex app-server --help` exposes stdio, Unix socket, and WebSocket transports, schema generation, daemon management, and WebSocket authentication options. No session was launched and no credentials were read.

The command below generated a schema bundle in a temporary directory without starting a model session:

```sh
codex app-server generate-json-schema --out /tmp/sgx-redesign-codex-protocol-20261018
```

Inspection of `ClientRequest.json`, `ServerRequest.json`, and `ServerNotification.json` confirmed these method names in that installed version:

| Capability | Locally generated schema evidence |
| --- | --- |
| Create, resume, inspect | `thread/start`, `thread/resume`, `thread/read`, `thread/list` |
| Start, steer, stop | `turn/start`, `turn/steer`, `turn/interrupt` |
| Observe work | `item/started`, `item/completed`, `turn/plan/updated`, `turn/diff/updated`, `turn/completed` |
| Receive requests | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/tool/requestUserInput` |
| Observe hooks and status | `hook/started`, `hook/completed`, `thread/status/changed` |

**Verified from official documentation:** app-server is the surface for custom interactive clients, including streamed activity and approvals. Generated schemas correspond to the installed CLI version. `turn/steer` targets an active turn with `expectedTurnId`; an interrupt request is separate from the resulting interrupted status. The documentation still labels app-server/WebSocket surfaces experimental and unsupported for production workloads. [Codex app-server](https://learn.chatgpt.com/docs/app-server)

**Recommendation:** build a version-pinned local app-server adapter for the deepest Codex integration, with contract tests against generated schemas. Store native thread, turn, and item IDs alongside sgx IDs. Treat the runtime as authoritative for tool permissions and execution status. Do not send synthetic “approved” responses merely because the sgx UI has a generic approval button.

For background jobs, official guidance points to the Codex SDK; the SDK supports starting, continuing, and resuming threads. The current page also says `codex mcp-server` has been removed. Do not design around that obsolete entry point. [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk)

**Verified:** Codex hooks support inline TOML, `SessionStart` sources including resume, compact, and fork, and tool hooks. `exec_command` is matched as `Bash`; `apply_patch` can match `apply_patch`, `Edit`, or `Write`. A post-tool hook cannot undo completed side effects. Cloud orchestration has different hook restrictions, and documented callback failures can fail open. [Codex hooks](https://learn.chatgpt.com/docs/hooks)

**Recommendation:** hooks are the companion integration when the user launches Codex elsewhere. They should enqueue small events locally and return promptly. Validate tool aliases, trust settings, event fields, and cloud/local mode separately. Do not promise complete observation from hooks alone.

### Claude Code

**Verified:** Claude Code documents session, pre/post-tool, tool-failure, permission, subagent, stop, and compaction events. Subagent callbacks carry identity fields; stop callbacks contain information distinct from a session ending. Hooks can come from user/project settings and plugins, and managed policy can restrict which hooks run. [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)

**Recommendation:** normalize supported callbacks into sgx events and preserve the native event name and raw envelope version. Track subagents as child runs. Use tool success, tool failure, run stopped, and session ended as distinct events. A tool callback only proves that callback's observation; an agent saying “tests passed” remains a claim until linked to a command result or CI record.

Treat transcript import as delayed recovery and historical search. It can reconstruct useful activity, but does not provide live control or a guarantee of complete history. Do not infer hidden reasoning or present a polished explanation as the agent's actual thought process.

### ACP and A2A

**Verified:** Agent Client Protocol's current default documentation describes v1, with a separate v2 draft. It negotiates client/agent capabilities and supports session creation, prompts, update notifications, cancellation, tool activity, and permission interaction. Session loading is capability-dependent. [ACP v1 overview](https://agentclientprotocol.com/protocol/v1/overview)

**Recommendation:** add ACP when sgx owns an interactive agent client and it connects a concrete runtime users want. It is a useful adapter boundary, but mapping every native runtime through it immediately would discard useful events or introduce adapter dependencies. Keep native events alongside normalized ones. Do not claim all agents support ACP or every ACP feature.

**Verified:** A2A describes communication between independently operated agents, including discovery through Agent Cards, tasks, messages, and artifacts. Its specification explicitly distinguishes this role from MCP's tool/resource role. The observed specification includes 1.0 protocol semantics and migration notes. [A2A specification](https://a2a-protocol.org/latest/specification/)

**Recommendation:** defer A2A until sgx must delegate to independent remote agent services. It is unnecessary for a local project knowledge server, two developers sharing a decision, or child agents inside one runtime. Preserve external run/task IDs so a future adapter can attach to the same work model.

## Team collaboration and durable knowledge

### Make review a first-class handoff

**Verified:** GitHub documents agent session tracking, follow-up steering, branch/PR work, and review as existing product behavior. It also documents querying a Copilot-created PR's session logs to understand changes and validation. [GitHub agent workflows](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents), [Exploring pull requests](https://docs.github.com/en/copilot/tutorials/explore-pull-requests)

**Recommendation:** the differentiation should be the joined explanation: intended outcome, changed concepts, affected repositories, evidence collected, unresolved questions, and decisions a reviewer must make. A raw transcript browser is useful drill-down, but insufficient as the primary team interface.

Link to source-provider PRs and checks rather than duplicating their authority. Start with imports of PR metadata, commits, review comments, and CI results; retain provider IDs and source URLs. The UI documentation above does not establish a public API for arbitrary session-log export or remote steering. Verify that API separately before promising integration controls.

### Separate observations, claims, and decisions

**Verified:** W3C PROV models provenance through entities, activities, agents, and relationships such as derivation and attribution. The overview is a Working Group Note dated 2013-04-30; related data-model documents have their own status. [W3C PROV overview](https://www.w3.org/TR/prov-overview/)

**Recommendation:** adopt its distinction without requiring RDF or a general ontology. Use the existing relational storage where it fits. A code observation is derived from a specific snapshot; a summary is derived from selected observations; an accepted decision is attributable to an authorized person. These should remain distinguishable when retrieved together.

Suggested records:

| Record | Minimum durable information |
| --- | --- |
| Evidence | Source URI/provider ID, repository/revision or content hash, extraction method, capture time, visibility, and locator |
| Claim | Statement, scope, author/run, supporting and contradicting evidence, review status, last validation, and superseded claim |
| Decision | Question, alternatives, criteria, chosen option, rationale, owner, acceptance event, consequences, and review trigger |
| Work | Intended outcome, scope, acceptance criteria, responsible actors, runs, artifacts, and review state |
| Run event | sgx run ID, native IDs, event type, occurrence and ingestion times, actor, causal parent, sequence/deduplication key, evidence references |

Avoid a single numeric confidence score that merges static-analysis confidence, model uncertainty, source freshness, and human acceptance. Those measure different things. Show a compact status such as “source observed,” “agent proposal,” “reviewed,” or “needs revalidation,” with details available.

### Preserve why decisions changed

**Verified:** Michael Nygard's ADR proposal records context, decision, status, and consequences, preserving superseded decisions so later developers can understand prior choices. The original article is dated 2011-11-15. [Documenting Architecture Decisions](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions)

**Recommendation:** retain those fields and add typed links to concepts, code, work, and evidence. Agents can draft alternatives and evidence; authorized people accept the decision or delegate that authority explicitly. Acceptance should target the exact proposal revision reviewed. If the proposal changes during review, show the change before accepting it.

When linked code changes, mark relevant evidence stale and schedule revalidation. Do not silently invalidate an architectural decision merely because one referenced file changed. Record the reason for the stale flag, the last verified revision, and the condition that would justify reconsidering the decision.

Keep accepted knowledge exportable as Markdown/JSON with stable IDs. Use indexes and embeddings as replaceable retrieval aids. A graph can connect records; it should not be the only interface for reading a decision or the only recoverable copy of team knowledge.

## Implementation boundaries to establish before a visual redesign

| Boundary | Required behavior |
| --- | --- |
| Domain services | UI, CLI, and agent tools use the same authorization, record revisions, and persistence operations. |
| Event ingestion | Duplicate delivery is safe; ordering gaps are visible; reconnecting does not fabricate events; raw/native fields remain inspectable. |
| Context assembly | Results identify scope, source snapshot, stale evidence, omissions, and the evidence supporting each important statement. |
| Runtime adapter | Reports version and capabilities such as observe, start, resume, steer, interrupt, and respond to runtime approval. Unsupported controls are disabled with a reason. |
| Collaboration | Record ownership, comments, review state, acceptance authority, and concurrent revisions independently of an agent session. |

The default activity view should answer: what outcome is being pursued, what changed, what was verified, what remains uncertain, and what needs a person. Tool-by-tool events remain available on demand. Show “observation lost” when an event stream disconnects, and “completed, awaiting review” when execution ends without accepted review.

A run's latest event is not sufficient evidence that it is still live. Use runtime status or a documented heartbeat/lease when available, and show last observation time otherwise. Never synthesize progress percentages from token counts.

## Forecasts and validation

**Forecast, moderate confidence:** teams will use multiple agent providers and move work between local and hosted runtimes. Existing vendor, ACP, and MCP surfaces make that plausible, but they do not establish how common this will become. Preserving portable project knowledge and native execution references is useful even if a team stays with one provider.

**Forecast, moderate confidence:** the scarce interface will be human review of accumulated changes, assumptions, and decisions. GitHub's session-to-review flows support the direction; they do not prove demand for a separate product. Test sgx on cross-repository work that requires remembering a previous decision, where provider-local session history is insufficient.

**Unknown:** how much lifecycle data each target client reliably delivers after crash, reconnect, compaction, or tool failure. Documentation is not interoperability evidence. Use these acceptance scenarios before claiming deep integration:

1. Run two concurrent agents through one context server; verify explicit identity, permissions, and read history remain separate.
2. Disconnect and reconnect during tool execution; verify the UI reconciles status and deduplicates events without claiming completion early.
3. Change a linked source revision; verify a cited claim shows why revalidation is needed while its historical evidence remains readable.
4. Propose, discuss, revise, and accept a decision; verify attribution, exact revision acceptance, and visibility in the next agent's briefing.
5. Attempt the same workflow through a minimal MCP client and a deep runtime adapter; verify both remain useful and unsupported controls are honestly reported.

This report validates source claims and local protocol surfaces. It does not validate SDK upgrades, runtime interoperability, team authorization implementation, or user demand. Those require the scenarios above and representative team use.
