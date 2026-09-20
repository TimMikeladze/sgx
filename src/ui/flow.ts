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
