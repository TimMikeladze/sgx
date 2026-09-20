# Flow Lenses Design

## Intent

`/graph` is a density instrument. Cosmos.gl settles hundreds of unlabelled
points under a force simulation, which answers "how tangled is this?" and
nothing more precise. The graph database already holds far more meaning than
that view can show: edge kind and resolution confidence, directory structure,
import cycles, test linkage, churn and co-change, and framework entry points.

This design adds a second instrument aimed at human understanding rather than
density: `/flow`, an xyflow surface with labelled nodes, deterministic
hierarchical layout, and readable edge direction. It is not one diagram but a
**lens system** — several projections of the same graph, each aimed at one
question, sharing one data contract, one layout pipeline and one inspector.

The first release ships the lens framework and two lenses, chosen because they
are the most demanding ones and therefore prove the framework: **architecture**
(nested containers) and **feature flow** (staged pipeline). Later lenses
(symbol neighbourhood, blast radius) are then a server builder plus a node
style, with no framework change.

`/graph` is unchanged and stays the density view.

## Two constraints discovered in the code

These shape the design and are recorded because they are not obvious from the
schema.

**Framework symbols are synthetic and file-spanning.** `src/flavors/enrich.ts`
creates `route`, `page`, `layout`, `middleware`, `proxy` and `operation`
symbols with `parent: 0`, `startLine: 1` and `endLine` at end of file. A
`route` symbol is a marker for the whole file, named `"GET /api/users/:id"` —
it is not the handler function and has no outgoing `calls` edges. The feature
flow lens therefore cannot walk out of an entry point directly. It bridges the
entry point to the real top-level symbols of the same file with a synthetic
`declares` edge built at view time. No migration, no new persisted edges, and
no change to what agents see over MCP or the CLI.

**sgx's own repository has no framework routes.** `sgx demo` indexes this
checkout, which is the primary way this UI gets looked at, and it would render
an empty feature flow lens if entry points meant framework symbols only. So
"entry point" is defined generally, per repository:

1. Symbols of kind `route`, `page`, `middleware` or `operation`, when the
   repository has any.
2. Otherwise **source roots** — exported functions, methods or classes that
   call something (so they top a real chain) and that nothing in *another file*
   reaches, ranked by outgoing call count.

   The cross-file qualifier matters: a CLI entry like `main` is invoked at
   module scope in its own file by `if (import.meta.main)`, so a naive "no
   inbound edges" rule would discard the very symbol the lens exists to show,
   while admitting leaf constants and interfaces that call nothing. Requiring an
   outgoing call and ignoring same-file invocation keeps `main` and drops both
   the noise and symbols like `login` that other files plainly reach.

The lens is then meaningful on any repository. Entry points carry the `entry`
flag whichever rule produced them, and `symbolKind` records what they actually
are, so the UI can label a `route` differently from a source-root `function`
without the lens needing two node types.

## Architecture

Lens construction is server-side, in a new module `src/ui/flow.ts` beside
`api.ts`, as pure functions over `Graph`. This matches how `graphView`,
`modules` and `hotspots` already work, keeps the SQL where SQL belongs, and
makes every lens testable under `bun test` without a DOM.

The rejected alternative was deriving lenses in the browser from `/api/modules`
and `/api/graph`. `modules()` exposes no file-level detail and nothing exposes
framework entry points, so the client would over-fetch and re-derive in
JavaScript what one query already does, losing the server-side test coverage
the repository gets everywhere else.

The external seam is one function and one endpoint:

```ts
export function flowView(graph: Graph, opts: FlowOptions): FlowView;
```

```text
GET /api/flow?lens=architecture&expand=src/ui,src/db&limit=…
GET /api/flow?lens=feature&seed=…&depth=…&limit=…
```

Parameters, with the same clamping style `server.ts` already uses for `/api/graph`:
`lens` is required and anything outside the two names is a 400. `expand` is a
comma-separated list of module names and defaults to empty, so every module
starts collapsed. `depth` defaults to 3 and clamps to 1–6, matching
`impact`. `limit` defaults to 180 and clamps to 1–500, matching `graphView`.
`seed` applies to the feature lens only and is ignored by the architecture
lens.

Both lenses return the same `FlowView`, so the client has one renderer, one
layout call and one inspector.

### Data contract

```ts
export type FlowLens = "architecture" | "feature";
/** What the node *is* structurally. The symbol's own kind travels in `symbolKind`. */
export type FlowNodeKind = "module" | "file" | "symbol";
export type FlowFlag = "cycle" | "collapsed" | "entry";

export interface FlowNode {
  /** Namespaced and stable: `mod:src/ui`, `file:src/ui/api.ts`, `sym:@twtp1`. */
  id: string;
  kind: FlowNodeKind;
  /** The database kind for symbol nodes: `function`, `route`, `page`, `class`, … */
  symbolKind?: string;
  label: string;
  /** Secondary line: signature, path, or route method. */
  sub?: string;
  /** Container node id; maps directly onto xyflow's `parentId`. */
  parent?: string;
  /** Present for symbol nodes, for deep links into `/symbol/$handle`. */
  handle?: string;
  path?: string;
  line?: number;
  /** Layer index for staged lenses; `undefined` when the lens is not staged. */
  stage?: number;
  metrics: { degree: number; loc?: number; files?: number };
  flags: FlowFlag[];
}

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  kind: GraphEdgeKind | "declares";
  /** Underlying edges aggregated into this one. */
  count: number;
  confidence: number;
  flags: ("cycle" | "violation")[];
}

export interface FlowView {
  epoch: number;
  lens: FlowLens;
  seed: string | null;
  truncated: boolean;
  nodes: FlowNode[];
  edges: FlowEdge[];
  layout: { direction: "RIGHT" | "DOWN"; grouped: boolean };
}
```

Namespaced ids let a single lens mix levels — a collapsed module box and an
expanded file can both appear as edge endpoints. `count` carries how many
underlying edges an aggregated edge stands for, so weight is honest rather
than implied by position. `layout` is the lens telling the client how to lay
itself out, which keeps layout policy with the lens that needs it instead of
branching in the renderer.

Ordering is deterministic throughout — nodes sorted by id within a parent,
edges by source then target then kind — so the same epoch produces the same
diagram, matching the guarantee `graphView` already makes.

### Architecture lens

Modules are container nodes, using the existing `moduleOf()` two-segment
grouping so this view and the `/modules` matrix always agree. A module in the
`expand` set renders its files as child nodes; a collapsed module is one box
carrying its file count and a `collapsed` flag. Import edges are aggregated to
whichever level each endpoint is visible at: file to file when both ends are
expanded, otherwise lifted to the enclosing module box, with `count` summed
across everything it absorbed. Cycle groups come from the `stronglyConnected`
result `modules()` already computes, flagging both the member nodes and the
edges that close the cycle.

This requires a small refactor: `modules()` currently computes its file-level
import rows and throws away everything except the matrix cells. That query
moves to an exported helper both `modules()` and the lens call, so there is one
definition of "imports between files" rather than two copies of the same SQL.

Layout is `elk.layered` with `hierarchyHandling: "INCLUDE_CHILDREN"`,
direction `RIGHT`. Expansion state lives in the URL and triggers re-layout.

Reads as: how the codebase is layered, which module is a hub, where the
layering leaks.

### Feature flow lens

Stage 0 is the entry points, per the general definition above. Each entry point
bridges to the top-level symbols of its own file via synthetic `declares`
edges. From there a bounded breadth-first walk over `calls` edges assigns every
reachable symbol a stage equal to its distance from the entry point, and that
stage becomes the ELK layer — so the diagram reads left to right as a pipeline
rather than as an arbitrary tree. With a `seed`, the walk starts from that one
entry point; without one, it starts from all of them, ranked by degree and cut
at `limit`.

Edge confidence renders as line style, because resolution confidence is
precisely the thing a reader should distrust, and the Cosmos view currently
discards it.

Reads as: what actually happens when this request or command runs.

### Client

```text
src/ui/web/pages/flow.tsx      lens switcher, URL state, inspector panel
src/ui/web/flow/view.ts        toReactFlow(view): pure FlowView -> xyflow nodes/edges
src/ui/web/flow/layout.ts      ELK invocation, lazily imported
src/ui/web/flow/nodes.tsx      node renderers per FlowNodeKind
```

`toReactFlow()` stays pure and DOM-free so it is unit-testable, mirroring how
`graphArrays()` is tested today in `pages/graph.test.ts`. The inspector reuses
`Panel`, `HandlePill` and `FileLink` from `components/bits`, and selection deep
links to `/symbol/$handle` and `/file/*` as the graph page already does.

`@xyflow/react` and `elkjs` are both loaded through dynamic `import()` inside
the flow route, exactly as `pages/graph.tsx` already does for
`@cosmos.gl/graph`, so no other screen pays for them. elkjs is the largest
addition to the UI bundle; `dist/sgx` will be measured before and after and the
real delta recorded in the implementation notes. dagre is a tenth the size but
cannot lay out children inside parents, which rules it out for the
architecture lens.

State in the URL: `lens`, `seed`, `expand`, `depth`, `limit` — so a diagram is
a link, consistent with `/graph`.

### Presentation and accessibility

xyflow's stylesheet is imported and then overridden with the existing design
tokens (`--panel`, `--line`, `--acc`, `--warn`, `--bad`) so nodes read as sgx
panels in both themes rather than as default xyflow. Node cards use the
established mono type scale. Cycles use `--bad`, entry points `--acc`.

The pane carries a descriptive `aria-label` and the page keeps an `aria-live`
selection summary, matching `pages/graph.tsx`. xyflow's built-in keyboard
navigation is left enabled, and the inspector panel gives the same information
as text.

## Testing

- `src/ui/flow.test.ts` against the `mini` and `flavors` fixtures: module
  containment, edges aggregating to the visible level with summed counts,
  cycle flags on members and closing edges, entry points at stage 0 with
  monotonically increasing stages outward, the source-root fallback when no
  framework symbols exist, and `truncated` set at the limit.
- `src/ui/web/flow/view.test.ts`: `toReactFlow()` maps `parent` to `parentId`,
  preserves handles, and translates edge kind and confidence to styles.
- `src/ui/ui.test.ts` gains coverage of the `/api/flow` endpoint including
  rejection of an unknown lens.

## Documentation

The README screen table, the `/api/*` endpoint list in the README, and
`docs/spec.md` §10 all gain `/flow`; `NAV` in `app-shell.tsx` gains the entry
with a `g` chord key.

## Non-goals

No user-defined or config-driven lenses. No persisted node positions or saved
layouts. No database migration — every lens reads existing tables. No change to
`/graph`, which remains the density view. No new edges written to the graph, so
CLI and MCP output is untouched.

## Possible follow-up

Making the route-to-handler relationship a real indexed edge rather than a
view-time bridge would improve `impact`, `context` and MCP output as well as
this lens. That is a change to the indexer with its own blast radius, so it is
deliberately out of scope here.
