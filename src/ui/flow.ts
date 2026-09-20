import { stronglyConnected } from "../analysis/check.ts";
import type { Graph } from "../db/graph.ts";
import { lookupSymbol } from "../index/handles.ts";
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
    const ref = opts.seed.trim();
    const found = lookupSymbol(graph, ref);
    if ("none" in found) throw new ApiError(404, `no symbol matches '${ref}'`);
    if ("candidates" in found) throw new ApiError(409, `'${ref}' is ambiguous: ${found.candidates.map((c) => c.handle).join(", ")}`);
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

  const declares = graph.stmt<SymRow, [number, string, string]>(
    `SELECT ${SYM_COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE s.file_id = ?1 AND s.handle != ?2 AND s.parent_id IS NULL
       AND s.kind NOT IN (SELECT value FROM json_each(?3))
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
      const bridged = (ENTRY_KINDS as readonly string[]).includes(node.kind) ? declares.all(node.file_id, node.handle, JSON.stringify(ENTRY_KINDS)) : [];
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

/** A lens-shaped projection of the graph for the /flow screen. */
export function flowView(graph: Graph, opts: FlowOptions): FlowView {
  if (opts.lens === "architecture") return architecture(graph, opts);
  if (opts.lens === "feature") return feature(graph, opts);
  throw new ApiError(400, `unknown lens '${opts.lens}'`);
}
