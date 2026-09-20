# Flow Lenses Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `/flow`, an xyflow screen with two server-built lenses over the existing graph — an architecture map of nested module containers and a staged feature-flow pipeline — beside the unchanged Cosmos density view at `/graph`.

**Architecture:** Lens construction is server-side in `src/ui/flow.ts` as pure functions over `Graph`, returning one `FlowView` shape for every lens through one endpoint `GET /api/flow`. The client has a single renderer: a pure `toReactFlow()` mapper, one ELK layout call, and one inspector panel. Adding a third lens later means a server builder and a node style, nothing else.

**Tech Stack:** Bun, TypeScript, SQLite, React 19, TanStack Router/Query, Tailwind v4, `@xyflow/react` 12.11.6, `elkjs` 0.12.0.

**Spec:** `docs/superpowers/specs/2026-09-20-flow-lenses-design.md`

## Global Constraints

- Lens builders are **pure functions over `Graph`** in `src/ui/flow.ts`, matching `graphView`/`modules`/`hotspots` in `src/ui/api.ts`. No DOM, no fetch, no I/O.
- **No database migration.** Every lens reads existing tables (`files`, `symbols`, `edges`). No new persisted edges — CLI and MCP output must be byte-identical after this work.
- **`/graph` and `graphView()` are not modified.** Cosmos stays the density view.
- **Deterministic output:** nodes sorted by id within a parent, edges sorted by source, then target, then kind. Calling a builder twice on the same epoch returns deeply equal results — assert this in tests, as `src/ui/modules.test.ts:28` already does for `modules()`.
- **Parameter clamping matches `src/ui/server.ts`:** `depth` default 3, clamp 1–6; `limit` default 180, clamp 1–500; unknown `lens` is `ApiError(400, …)`.
- **Namespaced node ids:** `mod:<module>`, `file:<path>`, `sym:<handle>`. Never bare.
- **`@xyflow/react` and `elkjs` load through dynamic `import()`** inside the flow route only, as `src/ui/web/pages/graph.tsx:70` already does for `@cosmos.gl/graph`.
- **Styling uses existing design tokens only** (`--panel`, `--line`, `--acc`, `--warn`, `--bad`, `--mut`, `--dim`) from `src/ui/web/styles.css`. No new colour values.
- Tests run with `bun test`; types with `bun run typecheck`. Both must pass before every commit.

---

### Task 1: Architecture lens (server)

Builds the module-container projection and extracts the file-level import query that `modules()` currently computes and discards.

**Files:**
- Create: `src/ui/flow.ts`
- Modify: `src/ui/api.ts:618-660` (extract `fileImportRows` from `modules()`)
- Test: `src/ui/flow.test.ts`

**Interfaces:**
- Consumes: `moduleOf(path)`, `ApiError`, `GraphEdgeKind` from `src/ui/api.ts`; `stronglyConnected(n, adj)` from `src/analysis/check.ts`; `Graph` from `src/db/graph.ts`.
- Produces: `FlowLens`, `FlowNodeKind`, `FlowFlag`, `FlowNode`, `FlowEdge`, `FlowView`, `FlowOptions`, `flowView(graph, opts)`, and `fileImportRows(graph)` exported from `src/ui/api.ts`.

- [ ] **Step 1: Write the failing test**

Create `src/ui/flow.test.ts`:

```ts
import { expect, test } from "bun:test";
import { makeTempRepo } from "../../test/helpers/repo.ts";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { flowView } from "./flow.ts";

/** Two modules that import each other, plus a third that only consumes. */
async function cycleRepo() {
  const repo = await makeTempRepo();
  await repo.write("src/a/one.ts", 'import { two } from "../b/two"; export function one() { return two(); }');
  await repo.write("src/b/two.ts", 'import { one } from "../a/one"; export function two() { return one(); }');
  await repo.write("src/c/three.ts", 'import { two } from "../b/two"; export function three() { return two(); }');
  return repo;
}

test("architecture lens collapses modules and lifts imports to the visible level", async () => {
  const repo = await cycleRepo();
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const view = flowView(graph, { lens: "architecture" });

      expect(view.lens).toBe("architecture");
      expect(view.layout).toEqual({ direction: "RIGHT", grouped: true });

      const ids = view.nodes.map((n) => n.id);
      expect(ids).toContain("mod:src/a");
      expect(ids).toContain("mod:src/b");
      expect(ids).toContain("mod:src/c");
      // Nothing is expanded, so no file nodes and no parents.
      expect(view.nodes.every((n) => n.kind === "module")).toBe(true);
      expect(view.nodes.every((n) => n.parent === undefined)).toBe(true);

      const a = view.nodes.find((n) => n.id === "mod:src/a")!;
      expect(a.flags).toContain("collapsed");
      expect(a.flags).toContain("cycle");
      expect(a.metrics.files).toBe(1);

      const c = view.nodes.find((n) => n.id === "mod:src/c")!;
      expect(c.flags).not.toContain("cycle");

      const ab = view.edges.find((e) => e.source === "mod:src/a" && e.target === "mod:src/b")!;
      expect(ab.kind).toBe("imports");
      expect(ab.count).toBeGreaterThan(0);
      expect(ab.flags).toContain("cycle");

      const cb = view.edges.find((e) => e.source === "mod:src/c" && e.target === "mod:src/b")!;
      expect(cb.flags).not.toContain("cycle");

      expect(flowView(graph, { lens: "architecture" })).toEqual(view);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});

test("expanding a module reveals its files and drops edges to file level", async () => {
  const repo = await cycleRepo();
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const view = flowView(graph, { lens: "architecture", expand: ["src/a", "src/b"] });

      const one = view.nodes.find((n) => n.id === "file:src/a/one.ts")!;
      expect(one.kind).toBe("file");
      expect(one.parent).toBe("mod:src/a");
      expect(view.nodes.find((n) => n.id === "mod:src/a")!.flags).not.toContain("collapsed");

      // Both ends expanded: the edge lands file to file.
      expect(view.edges.some((e) => e.source === "file:src/a/one.ts" && e.target === "file:src/b/two.ts")).toBe(true);
      // src/c stayed collapsed, so its edge stays lifted to the module box.
      expect(view.edges.some((e) => e.source === "mod:src/c" && e.target === "file:src/b/two.ts")).toBe(true);
      expect(view.nodes.some((n) => n.id === "file:src/c/three.ts")).toBe(false);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});

test("an unknown lens is rejected", async () => {
  const repo = await cycleRepo();
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      expect(() => flowView(graph, { lens: "nope" as never })).toThrow(/unknown lens/);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test src/ui/flow.test.ts`
Expected: FAIL — cannot resolve module `./flow.ts`.

- [ ] **Step 3: Extract the shared file-import query**

In `src/ui/api.ts`, lift the query currently inline in `modules()` to an exported helper placed directly above `modules()`:

```ts
export interface FileImportRow {
  from: string;
  to: string;
  count: number;
}

/** Import counts between distinct files; shared by the module matrix and the architecture lens. */
export function fileImportRows(graph: Graph): FileImportRow[] {
  return graph
    .stmt<FileImportRow, []>(
      `SELECT sf.path AS "from", df.path AS "to", count(*) AS count FROM edges e
       JOIN symbols s ON s.id = e.src JOIN files sf ON sf.id = s.file_id
       JOIN symbols d ON d.id = e.dst JOIN files df ON df.id = d.file_id
       WHERE e.kind = 'imports' AND sf.id != df.id GROUP BY sf.id, df.id ORDER BY sf.path, df.path`,
    )
    .all();
}
```

Then in `modules()` replace the local `edges` query with `const edges = fileImportRows(graph);` and update the loop body to use the new column names:

```ts
  const edges = fileImportRows(graph);
  const cellMap = new Map<string, number>();
  const cellEdges = new Map<string, { from: string; to: string; count: number }[]>();
  for (const e of edges) {
    const from = moduleOf(e.from);
    const to = moduleOf(e.to);
    const key = `${from}\0${to}`;
    cellMap.set(key, (cellMap.get(key) ?? 0) + e.count);
    const list = cellEdges.get(key) ?? [];
    list.push({ from: e.from, to: e.to, count: e.count });
    cellEdges.set(key, list);
  }
```

- [ ] **Step 4: Verify the refactor changed no behaviour**

Run: `bun test src/ui/modules.test.ts`
Expected: PASS — the existing matrix test is the regression guard for this extraction.

- [ ] **Step 5: Create `src/ui/flow.ts` with the contract and the architecture lens**

```ts
import { stronglyConnected } from "../analysis/check.ts";
import type { Graph } from "../db/graph.ts";
import { ApiError, fileImportRows, moduleOf, type GraphEdgeKind } from "./api.ts";

export type FlowLens = "architecture" | "feature";
/** What the node is structurally; the database's own kind travels in `symbolKind`. */
export type FlowNodeKind = "module" | "file" | "symbol";
export type FlowFlag = "cycle" | "collapsed" | "entry";

export interface FlowNode {
  /** Namespaced and stable: `mod:src/ui`, `file:src/ui/api.ts`, `sym:@twtp1`. */
  id: string;
  kind: FlowNodeKind;
  /** Database kind for symbol nodes: `function`, `route`, `page`, `class`, … */
  symbolKind?: string;
  label: string;
  /** Secondary line: signature, path, or route method. */
  sub?: string;
  /** Container node id; maps directly onto xyflow's `parentId`. */
  parent?: string;
  handle?: string;
  path?: string;
  line?: number;
  /** Layer index for staged lenses; undefined when the lens is not staged. */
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

export interface FlowOptions {
  lens: FlowLens;
  /** Architecture lens: module names rendered expanded. */
  expand?: readonly string[];
  /** Feature lens: one entry point to start from. */
  seed?: string;
  depth?: number;
  limit?: number;
}

const DEFAULT_DEPTH = 3;
const DEFAULT_LIMIT = 180;

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Edges sorted the same way everywhere, so a view is reproducible. */
function sortEdges(edges: FlowEdge[]): FlowEdge[] {
  return edges.sort((a, b) =>
    a.source < b.source ? -1 : a.source > b.source ? 1 : a.target < b.target ? -1 : a.target > b.target ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0,
  );
}

/** Nodes ordered by container then id, so parents precede their children. */
function sortNodes(nodes: FlowNode[]): FlowNode[] {
  return nodes.sort((a, b) => {
    const pa = a.parent ?? "";
    const pb = b.parent ?? "";
    return pa < pb ? -1 : pa > pb ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function architecture(graph: Graph, opts: FlowOptions): FlowView {
  const expanded = new Set(opts.expand ?? []);
  const limit = clamp(opts.limit, DEFAULT_LIMIT, 1, 500);

  const files = graph.stmt<{ path: string; loc: number }, []>("SELECT path, loc FROM files WHERE lang != '' ORDER BY path").all();
  const filesOf = new Map<string, { path: string; loc: number }[]>();
  for (const file of files) {
    const module = moduleOf(file.path);
    const list = filesOf.get(module) ?? [];
    list.push(file);
    filesOf.set(module, list);
  }
  const names = [...filesOf.keys()].sort();
  const index = new Map(names.map((name, i) => [name, i]));

  const rows = fileImportRows(graph);

  // Module-level cycles, exactly as the /modules matrix computes them.
  const adjacency: number[][] = names.map(() => []);
  for (const row of rows) {
    const from = index.get(moduleOf(row.from));
    const to = index.get(moduleOf(row.to));
    if (from !== undefined && to !== undefined) adjacency[from]!.push(to);
  }
  const cycleOf = new Map<string, number>();
  stronglyConnected(names.length, adjacency)
    .filter((group) => group.length > 1)
    .forEach((group, i) => group.forEach((member) => cycleOf.set(names[member]!, i)));
  const sameCycle = (a: string, b: string) => a !== b && cycleOf.has(a) && cycleOf.get(a) === cycleOf.get(b);

  const degree = new Map<string, number>();
  const bump = (id: string, n: number) => degree.set(id, (degree.get(id) ?? 0) + n);

  /** The visible node for a file: its own node when expanded, else its module box. */
  const visible = (path: string) => (expanded.has(moduleOf(path)) ? `file:${path}` : `mod:${moduleOf(path)}`);

  const merged = new Map<string, FlowEdge>();
  for (const row of rows) {
    const source = visible(row.from);
    const target = visible(row.to);
    if (source === target) continue;
    const id = `${source}->${target}`;
    const existing = merged.get(id);
    if (existing) existing.count += row.count;
    else
      merged.set(id, {
        id,
        source,
        target,
        kind: "imports",
        count: row.count,
        confidence: 1,
        flags: sameCycle(moduleOf(row.from), moduleOf(row.to)) ? ["cycle"] : [],
      });
    bump(source, row.count);
    bump(target, row.count);
  }

  const nodes: FlowNode[] = [];
  for (const name of names) {
    const own = filesOf.get(name)!;
    const open = expanded.has(name);
    nodes.push({
      id: `mod:${name}`,
      kind: "module",
      label: name,
      sub: `${own.length} ${own.length === 1 ? "file" : "files"}`,
      metrics: { degree: degree.get(`mod:${name}`) ?? 0, files: own.length, loc: own.reduce((sum, f) => sum + f.loc, 0) },
      flags: [...(cycleOf.has(name) ? (["cycle"] as const) : []), ...(open ? [] : (["collapsed"] as const))],
    });
    if (!open) continue;
    for (const file of own.slice(0, limit)) {
      nodes.push({
        id: `file:${file.path}`,
        kind: "file",
        label: file.path.slice(name === "." ? 0 : name.length + 1),
        sub: `${file.loc} lines`,
        parent: `mod:${name}`,
        path: file.path,
        metrics: { degree: degree.get(`file:${file.path}`) ?? 0, loc: file.loc },
        flags: cycleOf.has(name) ? ["cycle"] : [],
      });
    }
  }

  const visibleIds = new Set(nodes.map((node) => node.id));
  const edges = [...merged.values()].filter((edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target));

  return {
    epoch: graph.epoch(),
    lens: "architecture",
    seed: null,
    truncated: names.some((name) => expanded.has(name) && filesOf.get(name)!.length > limit),
    nodes: sortNodes(nodes),
    edges: sortEdges(edges),
    layout: { direction: "RIGHT", grouped: true },
  };
}

/** A lens-shaped projection of the graph for the /flow screen. */
export function flowView(graph: Graph, opts: FlowOptions): FlowView {
  if (opts.lens === "architecture") return architecture(graph, opts);
  throw new ApiError(400, `unknown lens '${opts.lens}'`);
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `bun test src/ui/flow.test.ts src/ui/modules.test.ts && bun run typecheck`
Expected: PASS — three flow tests, the modules regression test, and a clean typecheck.

- [ ] **Step 7: Commit**

```bash
git add src/ui/flow.ts src/ui/flow.test.ts src/ui/api.ts
git commit -m "feat(ui): architecture lens over module containers

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>"
```

---

### Task 2: Feature flow lens (server)

Entry points by the spec's two-rule fallback, bridged into their file's real symbols, then staged by BFS distance over `calls`.

**Files:**
- Modify: `src/ui/flow.ts` (add `feature()`, dispatch it from `flowView`)
- Test: `src/ui/flow.test.ts` (append)

**Interfaces:**
- Consumes: everything Task 1 produced; `lookupSymbol(graph, ref)` from `src/index/handles.ts`.
- Produces: `flowView(graph, { lens: "feature", … })` returning `FlowView` with `layout: { direction: "RIGHT", grouped: false }` and `stage` populated on every node.

- [ ] **Step 1: Write the failing test**

Append to `src/ui/flow.test.ts`:

```ts
import { copyFixture } from "../../test/helpers/repo.ts";

test("feature lens stages framework routes and bridges them into their handlers", async () => {
  const repo = await copyFixture("flavors");
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const view = flowView(graph, { lens: "feature" });

      expect(view.lens).toBe("feature");
      expect(view.layout).toEqual({ direction: "RIGHT", grouped: false });

      const route = view.nodes.find((n) => n.symbolKind === "route")!;
      expect(route.label).toBe("GET /users/:id");
      expect(route.stage).toBe(0);
      expect(route.flags).toContain("entry");
      expect(route.kind).toBe("symbol");

      // The route symbol has no calls edges of its own, so the lens bridges it
      // into the real handler declared in the same file.
      const bridge = view.edges.find((e) => e.kind === "declares" && e.source === route.id)!;
      const handler = view.nodes.find((n) => n.id === bridge.target)!;
      expect(handler.path).toBe("apps/api/app.py");
      expect(handler.stage).toBe(1);
      expect(handler.flags).not.toContain("entry");

      expect(flowView(graph, { lens: "feature" })).toEqual(view);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});

test("feature lens falls back to source roots when the repo has no framework routes", async () => {
  const repo = await copyFixture("mini");
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const view = flowView(graph, { lens: "feature" });

      // mini has no route/page symbols; `main` is exported and nothing calls it.
      const main = view.nodes.find((n) => n.label === "main")!;
      expect(main.stage).toBe(0);
      expect(main.flags).toContain("entry");
      expect(main.symbolKind).toBe("function");

      // main -> login -> validate: stage increases with call distance.
      const login = view.nodes.find((n) => n.label === "login")!;
      expect(login.stage).toBe(1);
      expect(view.edges.some((e) => e.source === main.id && e.target === login.id && e.kind === "calls")).toBe(true);
      const validate = view.nodes.find((n) => n.label === "validate");
      expect(validate?.stage).toBe(2);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});

test("feature lens seeds from one entry point and bounds by depth", async () => {
  const repo = await copyFixture("mini");
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const all = flowView(graph, { lens: "feature" });
      const main = all.nodes.find((n) => n.label === "main")!;

      const seeded = flowView(graph, { lens: "feature", seed: main.handle!, depth: 1 });
      expect(seeded.seed).toBe(main.handle!);
      expect(seeded.nodes.filter((n) => n.stage === 0)).toHaveLength(1);
      expect(seeded.nodes.every((n) => n.stage! <= 1)).toBe(true);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test src/ui/flow.test.ts`
Expected: FAIL — the three new tests throw `unknown lens 'feature'`; Task 1's tests still pass.

- [ ] **Step 3: Implement the feature lens**

In `src/ui/flow.ts`, add the import and the builder, then dispatch it.

```ts
import { lookupSymbol } from "../index/handles.ts";
```

```ts
const ENTRY_KINDS = ["route", "page", "middleware", "operation"] as const;

interface SymRow {
  id: number;
  handle: string;
  name: string;
  kind: string;
  signature: string;
  path: string;
  line: number;
  file_id: number;
  degree: number;
}

const SYM_COLUMNS = `s.id, s.handle, s.name, s.kind, s.signature, f.path, s.start_line AS line, s.file_id,
  (SELECT count(*) FROM edges d WHERE d.kind IN ('calls','references') AND (d.src = s.id OR d.dst = s.id)) AS degree`;

/**
 * Entry points, per the spec's two rules: framework symbols when the repository
 * has any, otherwise source roots — exported callables that call something and
 * that no other file reaches.
 */
function entryPoints(graph: Graph, limit: number): SymRow[] {
  const framework = graph
    .stmt<SymRow, [string, number]>(
      `SELECT ${SYM_COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.kind IN (SELECT value FROM json_each(?1))
       ORDER BY degree DESC, f.path, s.handle LIMIT ?2`,
    )
    .all(JSON.stringify(ENTRY_KINDS), limit);
  if (framework.length > 0) return framework;
  // A source root calls something (so it tops a real chain) and nothing in
  // another file reaches it. A module-scope self-invocation, as `main` gets
  // from `if (import.meta.main)`, still counts as a root.
  return graph
    .stmt<SymRow & { outbound: number }, [number]>(
      `SELECT ${SYM_COLUMNS},
         (SELECT count(*) FROM edges o WHERE o.src = s.id AND o.kind = 'calls') AS outbound
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.exported = 1 AND s.kind IN ('function', 'method', 'class')
         AND EXISTS (SELECT 1 FROM edges o WHERE o.src = s.id AND o.kind = 'calls')
         AND NOT EXISTS (
           SELECT 1 FROM edges e JOIN symbols src ON src.id = e.src
           WHERE e.dst = s.id AND e.kind IN ('calls', 'references') AND src.file_id != s.file_id)
       ORDER BY outbound DESC, f.path, s.handle LIMIT ?1`,
    )
    .all(limit);
}

function feature(graph: Graph, opts: FlowOptions): FlowView {
  const depth = clamp(opts.depth, DEFAULT_DEPTH, 1, 6);
  const limit = clamp(opts.limit, DEFAULT_LIMIT, 1, 500);

  let seed: string | null = null;
  let roots: SymRow[];
  if (opts.seed?.trim()) {
    const found = lookupSymbol(graph, opts.seed.trim());
    if ("none" in found) throw new ApiError(404, `no symbol matches '${opts.seed.trim()}'`);
    if ("candidates" in found) throw new ApiError(409, `'${opts.seed.trim()}' is ambiguous: ${found.candidates.map((c) => c.handle).join(", ")}`);
    seed = found.symbol.handle;
    roots = graph
      .stmt<SymRow, [string]>(`SELECT ${SYM_COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.handle = ?1`)
      .all(seed);
  } else {
    roots = entryPoints(graph, Math.min(limit, 12));
  }

  const byId = new Map<number, SymRow>();
  const stage = new Map<number, number>();
  const entries = new Set<number>();
  const edges: FlowEdge[] = [];
  let truncated = false;

  for (const root of roots) {
    byId.set(root.id, root);
    stage.set(root.id, 0);
    entries.add(root.id);
  }

  const declares = graph.stmt<SymRow, [number, string]>(
    `SELECT ${SYM_COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE s.file_id = ?1 AND s.handle != ?2 AND s.parent_id IS NULL AND s.kind NOT IN (SELECT value FROM json_each('${JSON.stringify(ENTRY_KINDS)}'))
     ORDER BY s.start_line, s.handle`,
  );
  const callees = graph.stmt<SymRow & { confidence: number }, [number]>(
    `SELECT ${SYM_COLUMNS}, max(e.confidence) AS confidence FROM edges e
     JOIN symbols s ON s.id = e.dst JOIN files f ON f.id = s.file_id
     WHERE e.src = ?1 AND e.kind = 'calls' GROUP BY s.id ORDER BY f.path, s.start_line, s.handle`,
  );

  const push = (source: SymRow, target: SymRow, kind: FlowEdge["kind"], confidence: number, nextStage: number) => {
    const id = `sym:${source.handle}->sym:${target.handle}:${kind}`;
    if (!edges.some((edge) => edge.id === id)) {
      edges.push({ id, source: `sym:${source.handle}`, target: `sym:${target.handle}`, kind, count: 1, confidence, flags: [] });
    }
    if (stage.has(target.id)) return false;
    if (byId.size >= limit) {
      truncated = true;
      return false;
    }
    byId.set(target.id, target);
    stage.set(target.id, nextStage);
    return true;
  };

  let frontier = [...roots];
  for (let level = 0; level < depth && frontier.length > 0; level++) {
    const next: SymRow[] = [];
    for (const node of frontier) {
      // Framework symbols span their whole file and carry no calls edges, so
      // bridge them into the real top-level symbols declared alongside them.
      const bridged = (ENTRY_KINDS as readonly string[]).includes(node.kind) ? declares.all(node.file_id, node.handle) : [];
      for (const target of bridged) if (push(node, target, "declares", 1, level + 1)) next.push(target);
      for (const target of callees.all(node.id)) if (push(node, target, "calls", target.confidence, level + 1)) next.push(target);
    }
    frontier = next;
  }

  const present = new Set([...byId.values()].map((row) => `sym:${row.handle}`));
  const nodes: FlowNode[] = [...byId.values()].map((row) => ({
    id: `sym:${row.handle}`,
    kind: "symbol",
    symbolKind: row.kind,
    label: row.name,
    sub: row.signature || `${row.path}:${row.line}`,
    handle: row.handle,
    path: row.path,
    line: row.line,
    stage: stage.get(row.id)!,
    metrics: { degree: row.degree },
    flags: entries.has(row.id) ? ["entry"] : [],
  }));

  return {
    epoch: graph.epoch(),
    lens: "feature",
    seed,
    truncated,
    nodes: sortNodes(nodes),
    edges: sortEdges(edges.filter((edge) => present.has(edge.source) && present.has(edge.target))),
    layout: { direction: "RIGHT", grouped: false },
  };
}
```

Then extend the dispatcher:

```ts
export function flowView(graph: Graph, opts: FlowOptions): FlowView {
  if (opts.lens === "architecture") return architecture(graph, opts);
  if (opts.lens === "feature") return feature(graph, opts);
  throw new ApiError(400, `unknown lens '${opts.lens}'`);
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test src/ui/flow.test.ts && bun run typecheck`
Expected: PASS — six flow tests and a clean typecheck.

If the framework test fails on `handler.stage`, print the node list first (`console.log(view.nodes.map(n => [n.label, n.symbolKind, n.stage]))`) and confirm the Python handler is indexed as a top-level symbol with `parent_id IS NULL`; adjust the `declares` query's parent filter to match what the parser actually produced rather than loosening the assertion.

- [ ] **Step 5: Commit**

```bash
git add src/ui/flow.ts src/ui/flow.test.ts
git commit -m "feat(ui): feature flow lens staged from entry points

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>"
```

---

### Task 3: `/api/flow` endpoint and typed client method

**Files:**
- Modify: `src/ui/server.ts:77-99` (add the route beside `graph`)
- Modify: `src/ui/web/lib/api.ts` (re-export the types, add `api.flow`)
- Test: `src/ui/ui.test.ts` (append)

**Interfaces:**
- Consumes: `flowView` and the `Flow*` types from `src/ui/flow.ts`.
- Produces: `api.flow(lens, opts)` on the client, returning `Promise<FlowView>`.

- [ ] **Step 1: Write the failing test**

Append to `src/ui/ui.test.ts`:

```ts
test("/api/flow serves both lenses and rejects an unknown one", async () => {
  const { ui } = await serve();

  const architecture = await get(ui, "/api/flow?lens=architecture");
  expect(architecture.status).toBe(200);
  expect(architecture.body.lens).toBe("architecture");
  expect(architecture.body.nodes.every((n: any) => n.id.startsWith("mod:"))).toBe(true);

  const expanded = await get(ui, "/api/flow?lens=architecture&expand=src/auth");
  expect(expanded.body.nodes.some((n: any) => n.parent === "mod:src/auth")).toBe(true);

  const feature = await get(ui, "/api/flow?lens=feature&depth=2");
  expect(feature.status).toBe(200);
  expect(feature.body.nodes.some((n: any) => n.flags.includes("entry"))).toBe(true);
  expect(feature.body.nodes.every((n: any) => n.stage <= 2)).toBe(true);

  const bad = await get(ui, "/api/flow?lens=nope");
  expect(bad.status).toBe(400);
  expect(bad.body.error).toMatch(/unknown lens/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test src/ui/ui.test.ts -t "api/flow"`
Expected: FAIL with status 404 and `no such endpoint: /api/flow`.

- [ ] **Step 3: Add the route**

In `src/ui/server.ts`, import `flowView` alongside the existing api imports and add this immediately after the `if (route === "graph") { … }` block:

```ts
      if (route === "flow") {
        const lens = q.get("lens") ?? "architecture";
        const expand = q.get("expand");
        return json(
          flowView(graph, {
            lens: lens as "architecture" | "feature",
            expand: expand === null ? undefined : expand.split(",").filter(Boolean),
            seed: q.get("seed") ?? undefined,
            depth: num(q.get("depth"), 3, 1, 6),
            limit: num(q.get("limit"), 180, 1, 500),
          }),
        );
      }
```

- [ ] **Step 4: Add the typed client method**

In `src/ui/web/lib/api.ts`, extend the type import and re-export with `FlowEdge`, `FlowLens`, `FlowNode`, `FlowView` from `../../flow.ts`, then add to the `api` object after `graph`:

```ts
  flow: (lens: FlowLens, opts: { expand?: readonly string[]; seed?: string; depth?: number; limit?: number } = {}) =>
    request<FlowView>("flow", { lens, expand: opts.expand?.join(","), seed: opts.seed, depth: opts.depth, limit: opts.limit }),
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bun test src/ui/ui.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/ui/server.ts src/ui/web/lib/api.ts src/ui/ui.test.ts
git commit -m "feat(ui): serve /api/flow for both lenses

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>"
```

---

### Task 4: Dependencies and the pure `toReactFlow` mapper

**Files:**
- Modify: `package.json` (add two dependencies)
- Create: `src/ui/web/flow/view.ts`
- Test: `src/ui/web/flow/view.test.ts`

**Interfaces:**
- Consumes: `FlowView`, `FlowNode`, `FlowEdge` from `@/lib/api`.
- Produces: `toReactFlow(view)` returning `{ nodes: RfNode[]; edges: RfEdge[] }`, and the exported types `RfNode`/`RfEdge` used by Task 5.

- [ ] **Step 1: Install the dependencies**

```bash
bun add @xyflow/react@12.11.6 elkjs@0.12.0
```

- [ ] **Step 2: Write the failing test**

Create `src/ui/web/flow/view.test.ts`:

```ts
import { expect, test } from "bun:test";
import type { FlowView } from "@/lib/api";
import { toReactFlow } from "./view.ts";

const view: FlowView = {
  epoch: 4,
  lens: "architecture",
  seed: null,
  truncated: false,
  nodes: [
    { id: "mod:src/a", kind: "module", label: "src/a", sub: "2 files", metrics: { degree: 3, files: 2 }, flags: ["cycle"] },
    { id: "file:src/a/one.ts", kind: "file", label: "one.ts", parent: "mod:src/a", path: "src/a/one.ts", metrics: { degree: 1 }, flags: [] },
    { id: "sym:@beta", kind: "symbol", symbolKind: "function", label: "beta", handle: "@beta", path: "src/b.ts", line: 2, stage: 1, metrics: { degree: 2 }, flags: ["entry"] },
  ],
  edges: [
    { id: "a->b", source: "mod:src/a", target: "sym:@beta", kind: "imports", count: 4, confidence: 1, flags: ["cycle"] },
    { id: "b->a", source: "sym:@beta", target: "file:src/a/one.ts", kind: "calls", count: 1, confidence: 0.5, flags: [] },
  ],
  layout: { direction: "RIGHT", grouped: true },
};

test("toReactFlow maps containment, node types and edge styling", () => {
  const { nodes, edges } = toReactFlow(view);

  const child = nodes.find((n) => n.id === "file:src/a/one.ts")!;
  expect(child.parentId).toBe("mod:src/a");
  expect(child.extent).toBe("parent");
  expect(child.type).toBe("file");

  const module = nodes.find((n) => n.id === "mod:src/a")!;
  expect(module.parentId).toBeUndefined();
  expect(module.data.flags).toContain("cycle");

  // The original FlowNode travels on the node, so the inspector reads real data.
  expect(nodes.find((n) => n.id === "sym:@beta")!.data.handle).toBe("@beta");

  const cycle = edges.find((e) => e.id === "a->b")!;
  expect(cycle.animated).toBe(false);
  expect(cycle.label).toBe("4");
  expect(cycle.style?.stroke).toBe("var(--bad)");

  // Low confidence must read as uncertain.
  expect(edges.find((e) => e.id === "b->a")!.style?.strokeDasharray).toBeTruthy();
});

test("toReactFlow is stable for the same view", () => {
  expect(toReactFlow(view)).toEqual(toReactFlow(view));
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `bun test src/ui/web/flow/view.test.ts`
Expected: FAIL — cannot resolve `./view.ts`.

- [ ] **Step 4: Implement the mapper**

Create `src/ui/web/flow/view.ts`:

```ts
/** Pure FlowView -> xyflow translation. No DOM and no layout, so it stays unit-testable. */
import type { FlowEdge, FlowNode, FlowView } from "@/lib/api";

export interface RfNode {
  id: string;
  type: FlowNode["kind"];
  position: { x: number; y: number };
  data: FlowNode;
  parentId?: string;
  extent?: "parent";
  /** Placeholder until ELK measures it; kept so the first paint is not zero-sized. */
  width: number;
  height: number;
}

export interface RfEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  animated: boolean;
  style: { stroke: string; strokeWidth: number; strokeDasharray?: string };
  data: FlowEdge;
}

export const NODE_SIZE: Record<FlowNode["kind"], { width: number; height: number }> = {
  module: { width: 210, height: 64 },
  file: { width: 190, height: 52 },
  symbol: { width: 210, height: 58 },
};

function edgeStroke(edge: FlowEdge): string {
  if (edge.flags.includes("cycle") || edge.flags.includes("violation")) return "var(--bad)";
  if (edge.kind === "declares") return "var(--mut)";
  return "var(--line)";
}

export function toReactFlow(view: FlowView): { nodes: RfNode[]; edges: RfEdge[] } {
  const nodes: RfNode[] = view.nodes.map((node) => ({
    id: node.id,
    type: node.kind,
    position: { x: 0, y: 0 },
    data: node,
    ...(node.parent ? { parentId: node.parent, extent: "parent" as const } : {}),
    ...NODE_SIZE[node.kind],
  }));

  const edges: RfEdge[] = view.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    label: edge.count > 1 ? String(edge.count) : undefined,
    animated: false,
    style: {
      stroke: edgeStroke(edge),
      strokeWidth: Math.min(3, 0.8 + Math.log2(edge.count + 1) * 0.5),
      // Anything the resolver was unsure about reads as a dashed, provisional line.
      ...(edge.confidence < 0.9 || edge.kind === "declares" ? { strokeDasharray: "4 3" } : {}),
    },
    data: edge,
  }));

  return { nodes, edges };
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bun test src/ui/web/flow/view.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add package.json bun.lock src/ui/web/flow/view.ts src/ui/web/flow/view.test.ts
git commit -m "feat(ui): xyflow mapper for flow views

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>"
```

---

### Task 5: Layout, node renderers, and the `/flow` screen

**Files:**
- Create: `src/ui/web/flow/layout.ts`, `src/ui/web/flow/nodes.tsx`, `src/ui/web/pages/flow.tsx`
- Modify: `src/ui/web/router.tsx`, `src/ui/web/components/app-shell.tsx:15-42`, `src/ui/web/styles.css`

**Interfaces:**
- Consumes: `toReactFlow`, `RfNode`, `RfEdge`, `NODE_SIZE` from `./view.ts`; `api.flow` from `@/lib/api`; `Panel`, `Empty`, `ErrorNote`, `FileLink`, `HandlePill` from `@/components/bits`.
- Produces: `layoutFlow(nodes, edges, direction)`, the node components, and the `/flow` route.

- [ ] **Step 1: Write the layout module**

Create `src/ui/web/flow/layout.ts`:

```ts
/** ELK is the only engine that lays children out inside parents, which the architecture lens needs. */
import { NODE_SIZE, type RfEdge, type RfNode } from "./view.ts";

/** Loaded lazily so only the /flow route pays for elkjs. */
let elk: import("elkjs/lib/elk-api").ELK | null = null;

async function engine() {
  if (!elk) {
    const { default: Elk } = await import("elkjs/lib/elk.bundled.js");
    elk = new Elk();
  }
  return elk;
}

export async function layoutFlow(nodes: RfNode[], edges: RfEdge[], direction: "RIGHT" | "DOWN"): Promise<RfNode[]> {
  if (nodes.length === 0) return nodes;
  const children = new Map<string, any[]>();
  const roots: any[] = [];
  for (const node of nodes) {
    const entry = {
      id: node.id,
      width: NODE_SIZE[node.data.kind].width,
      height: NODE_SIZE[node.data.kind].height,
      children: [] as any[],
      layoutOptions: node.data.stage === undefined ? {} : { "elk.layered.layering.layerId": String(node.data.stage) },
    };
    children.set(node.id, entry.children);
    if (node.parentId) children.get(node.parentId)?.push(entry);
    else roots.push(entry);
  }

  const laid = await (await engine()).layout({
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": direction,
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.layered.spacing.nodeNodeBetweenLayers": "56",
      "elk.spacing.nodeNode": "24",
      "elk.padding": "[top=34,left=16,bottom=16,right=16]",
    },
    children: roots,
    edges: edges.map((edge) => ({ id: edge.id, sources: [edge.source], targets: [edge.target] })),
  });

  const positions = new Map<string, { x: number; y: number; width: number; height: number }>();
  const walk = (node: any) => {
    for (const child of node.children ?? []) {
      positions.set(child.id, { x: child.x ?? 0, y: child.y ?? 0, width: child.width ?? 0, height: child.height ?? 0 });
      walk(child);
    }
  };
  walk(laid);

  // ELK gives child coordinates relative to the parent, which is exactly what xyflow expects.
  return nodes.map((node) => {
    const box = positions.get(node.id);
    return box ? { ...node, position: { x: box.x, y: box.y }, width: box.width, height: box.height } : node;
  });
}
```

- [ ] **Step 2: Write the node renderers**

Create `src/ui/web/flow/nodes.tsx`:

```tsx
import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { FlowNode } from "@/lib/api";
import { cn } from "@/lib/utils";

function Ports() {
  return (
    <>
      <Handle type="target" position={Position.Left} className="!h-1.5 !w-1.5 !border-0 !bg-dim" />
      <Handle type="source" position={Position.Right} className="!h-1.5 !w-1.5 !border-0 !bg-dim" />
    </>
  );
}

function shell(node: FlowNode) {
  return cn(
    "rounded-md border bg-panel px-2.5 py-1.5",
    node.flags.includes("cycle") ? "border-bad" : node.flags.includes("entry") ? "border-acc" : "border-line",
  );
}

/** A directory container; children are laid out inside it by ELK. */
export function ModuleNode({ data }: NodeProps & { data: FlowNode }) {
  return (
    <div className={cn(shell(data), "h-full w-full !bg-side/60")}>
      <Ports />
      <div className="truncate font-mono text-[12px] font-medium">{data.label}</div>
      <div className="truncate font-mono text-[10.5px] text-dim">{data.sub}</div>
    </div>
  );
}

export function FileNode({ data }: NodeProps & { data: FlowNode }) {
  return (
    <div className={shell(data)}>
      <Ports />
      <div className="truncate font-mono text-[11.5px]">{data.label}</div>
      <div className="truncate font-mono text-[10.5px] text-dim">{data.sub}</div>
    </div>
  );
}

export function SymbolNode({ data }: NodeProps & { data: FlowNode }) {
  return (
    <div className={shell(data)}>
      <Ports />
      <div className="flex items-baseline gap-1.5">
        <span className="truncate font-mono text-[12px] font-medium">{data.label}</span>
        <span className="shrink-0 font-mono text-[10px] text-dim">{data.symbolKind}</span>
      </div>
      <div className="truncate font-mono text-[10.5px] text-mut">{data.sub}</div>
    </div>
  );
}

export const NODE_TYPES = { module: ModuleNode, file: FileNode, symbol: SymbolNode };
```

- [ ] **Step 3: Write the page**

Create `src/ui/web/pages/flow.tsx`:

```tsx
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Background, ReactFlow, ReactFlowProvider, type NodeMouseHandler } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { Empty, ErrorNote, FileLink, HandlePill, Panel } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { NODE_TYPES } from "@/flow/nodes";
import { layoutFlow } from "@/flow/layout";
import { toReactFlow, type RfEdge, type RfNode } from "@/flow/view";
import { api, type FlowLens, type FlowNode } from "@/lib/api";
import { fmt } from "@/lib/format";

const LENSES: { value: FlowLens; label: string; blurb: string }[] = [
  { value: "architecture", label: "Architecture", blurb: "Modules and the imports between them. Select a module to expand it." },
  { value: "feature", label: "Feature flow", blurb: "Entry points on the left, the call chain flowing right." },
];

function Inspector({ node, onExpand, expanded }: { node: FlowNode | undefined; onExpand: (module: string) => void; expanded: boolean }) {
  if (!node) return <Empty>Select a node to inspect it.</Empty>;
  const module = node.kind === "module" ? node.label : undefined;
  return (
    <div className="flex flex-col gap-3 p-3">
      <div>
        {node.handle && <div className="mb-1.5"><HandlePill handle={node.handle} /></div>}
        <div className="break-words font-mono text-[13px] font-medium">{node.label}</div>
        <div className="font-mono text-[10.5px] text-dim">{node.symbolKind ?? node.kind}</div>
      </div>
      {node.path && <FileLink path={node.path} line={node.line} />}
      <dl className="grid grid-cols-2 gap-2 border-y border-line2 py-2 text-center">
        <div><dt className="text-[10.5px] text-dim">Degree</dt><dd className="font-mono text-[13px]">{fmt(node.metrics.degree)}</dd></div>
        <div>
          <dt className="text-[10.5px] text-dim">{node.metrics.files !== undefined ? "Files" : "Stage"}</dt>
          <dd className="font-mono text-[13px]">{fmt(node.metrics.files ?? node.stage ?? 0)}</dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-1.5">
        {module && <Button variant="secondary" onClick={() => onExpand(module)}>{expanded ? "Collapse" : "Expand"}</Button>}
        {node.handle && <Button asChild><Link to="/symbol/$handle" params={{ handle: node.handle }}><ExternalLink />Open symbol</Link></Button>}
      </div>
    </div>
  );
}

export function FlowPage({ lens, expand, seed, depth }: { lens: FlowLens; expand: string; seed: string; depth: number }) {
  const navigate = useNavigate();
  const expandList = expand.split(",").filter(Boolean);
  const [selected, setSelected] = useState<string | null>(null);
  const [graph, setGraph] = useState<{ nodes: RfNode[]; edges: RfEdge[] } | null>(null);

  const update = (next: Partial<{ lens: FlowLens; expand: string; seed: string; depth: number }>) =>
    navigate({ to: "/flow", search: { lens, expand, seed, depth, ...next }, replace: true });

  const query = useQuery({
    queryKey: ["flow", lens, expand, seed, depth],
    queryFn: () => api.flow(lens, { expand: expandList, seed: seed || undefined, depth }),
    placeholderData: (previous) => previous,
  });
  const data = query.data;

  useEffect(() => {
    if (!data) return;
    let stale = false;
    const mapped = toReactFlow(data);
    void layoutFlow(mapped.nodes, mapped.edges, data.layout.direction).then((nodes) => {
      if (!stale) setGraph({ nodes, edges: mapped.edges });
    });
    return () => { stale = true; };
  }, [data]);

  useEffect(() => {
    if (selected && data && !data.nodes.some((node) => node.id === selected)) setSelected(null);
  }, [data, selected]);

  const selectedNode = data?.nodes.find((node) => node.id === selected);
  const onNodeClick: NodeMouseHandler = (_event, node) => setSelected(node.id);
  const toggleExpand = (module: string) => {
    const next = expandList.includes(module) ? expandList.filter((m) => m !== module) : [...expandList, module];
    void update({ expand: next.join(",") });
  };

  return (
    <main className="flex flex-col gap-3 p-4 max-[760px]:p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Lens" className="flex overflow-hidden rounded-md border border-line bg-panel">
          {LENSES.map((option) => (
            <button
              key={option.value}
              aria-pressed={lens === option.value}
              onClick={() => void update({ lens: option.value, expand: "", seed: "" })}
              className={`border-l border-line px-2.5 py-1 text-[11.5px] first:border-l-0 ${lens === option.value ? "bg-hov text-tx" : "text-mut"}`}
            >
              {option.label}
            </button>
          ))}
        </div>
        {lens === "feature" && (
          <label className="flex items-center gap-1.5 text-[11.5px] text-mut">Depth
            <select value={depth} onChange={(event) => void update({ depth: Number(event.target.value) })} className="h-7 rounded-md border border-line bg-panel px-2 font-mono text-[12px] text-tx">
              {[1, 2, 3, 4, 5, 6].map((value) => <option key={value}>{value}</option>)}
            </select>
          </label>
        )}
        <span className="text-[11.5px] text-dim">{LENSES.find((option) => option.value === lens)!.blurb}</span>
        {data && <span className="ml-auto font-mono text-[10.5px] text-dim">epoch {data.epoch} · {fmt(data.nodes.length)} nodes · {fmt(data.edges.length)} edges{data.truncated ? " · bounded" : ""}</span>}
      </div>

      {query.isError ? <Panel title="Flow"><ErrorNote error={query.error} /></Panel> : !data ? <Panel title="Flow"><Empty>Building the view…</Empty></Panel> : data.nodes.length === 0 ? <Panel title="Flow"><Empty>Nothing to show for this lens yet.</Empty></Panel> : (
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_270px] gap-3 max-[980px]:grid-cols-1">
          <div className="h-[620px] overflow-hidden rounded-lg border border-line bg-panel max-[760px]:h-[440px]">
            <ReactFlowProvider>
              <ReactFlow
                nodes={graph?.nodes ?? []}
                edges={graph?.edges ?? []}
                nodeTypes={NODE_TYPES}
                onNodeClick={onNodeClick}
                onPaneClick={() => setSelected(null)}
                fitView
                minZoom={0.15}
                proOptions={{ hideAttribution: false }}
                aria-label={`${lens} lens with ${data.nodes.length} nodes and ${data.edges.length} relationships`}
              >
                <Background color="var(--line2)" gap={22} />
              </ReactFlow>
            </ReactFlowProvider>
          </div>
          <Panel title="Selection" sub={selectedNode?.label} className="self-start">
            <Inspector node={selectedNode} expanded={!!selectedNode && expandList.includes(selectedNode.label)} onExpand={toggleExpand} />
          </Panel>
        </div>
      )}
      <p className="sr-only" aria-live="polite">{selectedNode ? `Selected ${selectedNode.label}` : `${data?.nodes.length ?? 0} nodes loaded`}</p>
    </main>
  );
}
```

- [ ] **Step 4: Register the route and the nav entry**

In `src/ui/web/router.tsx`, import `FlowPage` and add before `symbolIndexRoute`:

```tsx
const flowRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/flow",
  validateSearch: (s: Record<string, unknown>): { lens: "architecture" | "feature"; expand: string; seed: string; depth: number } => ({
    lens: s.lens === "feature" ? "feature" : "architecture",
    expand: typeof s.expand === "string" ? s.expand : "",
    seed: typeof s.seed === "string" ? s.seed : "",
    depth: typeof s.depth === "number" && s.depth >= 1 && s.depth <= 6 ? Math.floor(s.depth) : 3,
  }),
  component: function Flow() {
    return <FlowPage {...flowRoute.useSearch()} />;
  },
});
```

Add `flowRoute` to `rootRoute.addChildren([...])`.

In `src/ui/web/components/app-shell.tsx`, add `"/flow"` to the `NavItem["to"]` union, import `Workflow` from `lucide-react`, add the entry after Graph, and add the title mapping:

```tsx
  { to: "/flow", label: "Flow", icon: Workflow, keys: "g w", chord: "w" },
```
```tsx
  ["/flow", "Flow"],
```

- [ ] **Step 5: Theme xyflow with the existing tokens**

Append to `src/ui/web/styles.css`:

```css
/* xyflow reads as an sgx panel in both themes; only design tokens are used. */
.react-flow {
  --xy-background-color: var(--panel);
  --xy-edge-stroke-default: var(--line);
  --xy-edge-label-background-color: var(--panel);
  --xy-edge-label-color: var(--mut);
  --xy-attribution-background-color: transparent;
}
.react-flow__node {
  font-family: var(--mono);
  color: var(--tx);
}
.react-flow__node:focus-visible {
  outline: 2px solid var(--acc);
  outline-offset: 2px;
}
.react-flow__edge-text {
  font-size: 10px;
  fill: var(--mut);
}
.react-flow__attribution {
  font-size: 9px;
  opacity: 0.45;
}
```

- [ ] **Step 6: Verify it builds and renders**

Run: `bun run typecheck && bun test && bun run build`
Expected: PASS, and `dist/sgx` written.

Then start it on a free port and look at it — do not kill anything already listening:

```bash
PORT=0 bun run demo
```

Use the browser agent to confirm, on the printed URL: `/flow` shows module boxes with import edges; selecting a module and pressing Expand reveals file nodes nested inside it and re-lays out; the Feature flow lens shows `main` flagged as an entry with the call chain to its right; the diagram is legible in both light and dark mode. Capture a screenshot of each lens.

- [ ] **Step 7: Commit**

```bash
git add src/ui/web/flow src/ui/web/pages/flow.tsx src/ui/web/router.tsx src/ui/web/components/app-shell.tsx src/ui/web/styles.css
git commit -m "feat(ui): /flow screen with ELK layout and lens switcher

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>"
```

---

### Task 6: Documentation and bundle measurement

**Files:**
- Modify: `README.md:417-462` (screen table and endpoint list), `docs/spec.md:351-380` (§10 screens)

**Interfaces:**
- Consumes: the finished `/flow` route and `/api/flow` endpoint.
- Produces: no code.

- [ ] **Step 1: Measure the bundle cost**

The spec commits to reporting the real delta rather than estimating it.

```bash
git stash list >/dev/null 2>&1
ls -l dist/sgx | awk '{print "after:", $5}'
git stash push -u -- src/ui/web/flow src/ui/web/pages/flow.tsx >/dev/null 2>&1 || true
```

Simpler and more reliable: check out the commit before Task 4, build, record the size, then return:

```bash
BASE=$(git rev-parse HEAD)
git checkout -q HEAD~3 && bun run build && ls -l dist/sgx | awk '{print "before:", $5}'
git checkout -q "$BASE" && bun run build && ls -l dist/sgx | awk '{print "after:", $5}'
```

Record both numbers — they go into the README sentence in Step 2.

- [ ] **Step 2: Update the README**

In the screen table after the `/graph` row, add:

```markdown
| `/flow` | xyflow lenses over the same graph: an architecture map of module containers with imports and cycles, and a feature-flow pipeline staged from entry points; lens, expansion, seed and depth in the URL |
```

Add `flow` to the endpoint sentence in that section, and after the hotspot-bubbles paragraph add a sentence with the real measured numbers, for example:

```markdown
The flow screen loads `@xyflow/react` and `elkjs` only when opened, so other
screens are unaffected; they add N MB to `dist/sgx` (X MB to Y MB).
```

- [ ] **Step 3: Update the spec's screen list**

In `docs/spec.md` §10, after the `/graph` bullet:

```markdown
  - `/flow`: xyflow lenses aimed at reading rather than density. The
    architecture lens renders directories as containers that expand to their
    files, with imports aggregated to whichever level is visible and cycles
    flagged; the feature lens stages entry points (framework routes, else
    exported symbols nothing calls) and walks `calls` outward. Lens,
    expansion, seed and depth are in the URL.
```

- [ ] **Step 4: Verify everything together**

Run: `bun test && bun run typecheck && bun run build && bun run e2e`
Expected: all PASS. Report the actual output; if `e2e` fails, fix it rather than noting it.

- [ ] **Step 5: Commit**

```bash
git add README.md docs/spec.md
git commit -m "docs: document the /flow lenses

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>"
```

---

## Self-Review

**Spec coverage.** Every section maps to a task: the data contract and architecture lens to Task 1 (including the `fileImportRows` refactor the spec calls for); the feature lens with both entry-point rules and the `declares` bridge to Task 2; the endpoint with its stated defaults and clamps to Task 3; `toReactFlow` purity to Task 4; ELK `INCLUDE_CHILDREN`, lazy loading, node renderers, URL state, token-only styling and the `aria-label`/`aria-live` pair to Task 5; README, `docs/spec.md` and the promised bundle measurement to Task 6. The non-goals need no task: no migration is written, `graphView` is never modified, and no lens persists positions.

**Placeholders.** None — every code step carries the code, every test step the assertions, and every run step its expected result.

**Type consistency.** `FlowNode`/`FlowEdge`/`FlowView` are defined once in Task 1 and imported unchanged afterwards; `NODE_SIZE` is defined in Task 4 and consumed by name in Task 5; `layoutFlow(nodes, edges, direction)` is called in Task 5 with the signature Task 5 defines; the node `type` strings (`module`/`file`/`symbol`) match `NODE_TYPES`' keys and `FlowNodeKind`; `api.flow(lens, opts)` is defined in Task 3 and called that way in Task 5.

**One risk worth naming for the executor.** Task 2's `declares` query assumes the FastAPI handler is indexed as a top-level symbol with `parent_id IS NULL`. Step 4 of that task says to inspect what the parser actually produced and adjust the query — not to loosen the assertion. If the handler turns out to be nested, the filter becomes "symbols whose parent is the file", and the test stays as written.
