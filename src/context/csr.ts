import type { Graph } from "../db/graph.ts";

/**
 * In-memory CSR adjacency over symbols (docs/spec.md §5): built once per epoch from `edges` x
 * confidence, plus parent<->child and module-level co-change edges. Row weights are normalised to
 * sum to 1 (a transition matrix), so `w[k]` is the probability of following edge `k` from its row.
 */
export interface Csr {
  epoch: number;
  n: number;
  /** Symbol row id of each node index, ascending. */
  ids: Int32Array;
  /** Node index of a symbol row id, or -1. */
  index: Int32Array;
  isModule: Uint8Array;
  /** Parent node index, or -1. */
  parent: Int32Array;
  rowPtr: Int32Array;
  col: Int32Array;
  w: Float32Array;
}

/** Kind weights of the spec; reverse edges count at half weight. */
export const KIND_WEIGHT: Record<string, number> = {
  calls: 1.0,
  extends: 0.8,
  implements: 0.8,
  references: 0.6,
  imports: 0.5,
  tests: 0.4,
  documents: 0.35,
};
const PARENT_CHILD = 0.7;
const COCHANGE = 0.3;
const REVERSE = 0.5;

const cache = new WeakMap<Graph, Csr>();

/** The CSR for the graph's current epoch; rebuilt only when the epoch (or node count) moved. */
export function getCsr(graph: Graph): Csr {
  const epoch = graph.epoch();
  const hit = cache.get(graph);
  if (hit && hit.epoch === epoch) return hit;
  const csr = buildCsr(graph, epoch);
  cache.set(graph, csr);
  return csr;
}

export function buildCsr(graph: Graph, epoch = graph.epoch()): Csr {
  const nodes = graph.stmt<{ id: number; parent_id: number | null; module: number }, []>("SELECT id, parent_id, kind = 'module' AS module FROM symbols ORDER BY id").all();
  const n = nodes.length;
  const ids = new Int32Array(n);
  const isModule = new Uint8Array(n);
  let maxId = 0;
  for (let i = 0; i < n; i++) {
    const r = nodes[i]!;
    ids[i] = r.id;
    isModule[i] = r.module;
    if (r.id > maxId) maxId = r.id;
  }
  const index = new Int32Array(maxId + 1).fill(-1);
  for (let i = 0; i < n; i++) index[ids[i]!] = i;
  const parent = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const p = nodes[i]!.parent_id;
    if (p !== null && index[p] !== undefined && index[p]! >= 0) parent[i] = index[p]!;
  }

  // Directed contributions, in a fixed order so sums (and so ranks) are reproducible.
  const from: number[] = [];
  const to: number[] = [];
  const wt: number[] = [];
  const add = (a: number, b: number, w: number) => {
    if (a < 0 || b < 0 || a === b || w <= 0) return;
    from.push(a);
    to.push(b);
    wt.push(w);
  };
  const lookup = (id: number) => (id <= maxId ? index[id]! : -1);
  for (const e of graph.stmt<{ src: number; dst: number; kind: string; confidence: number }, []>("SELECT src, dst, kind, confidence FROM edges ORDER BY src, dst, kind").all()) {
    const base = (KIND_WEIGHT[e.kind] ?? 0.5) * e.confidence;
    const a = lookup(e.src);
    const b = lookup(e.dst);
    add(a, b, base);
    add(b, a, base * REVERSE);
  }
  for (let i = 0; i < n; i++) {
    if (parent[i]! >= 0) {
      add(parent[i]!, i, PARENT_CHILD);
      add(i, parent[i]!, PARENT_CHILD);
    }
  }
  for (const c of graph
    .stmt<{ a: number; b: number; support: number }, []>(
      `SELECT ma.id AS a, mb.id AS b, c.support FROM cochange c
       JOIN symbols ma ON ma.file_id = c.file_a AND ma.kind = 'module'
       JOIN symbols mb ON mb.file_id = c.file_b AND mb.kind = 'module' ORDER BY c.file_a, c.file_b`,
    )
    .all()) {
    add(lookup(c.a), lookup(c.b), COCHANGE * c.support);
    add(lookup(c.b), lookup(c.a), COCHANGE * c.support);
  }

  const m = from.length;
  const rowPtr = new Int32Array(n + 1);
  for (let k = 0; k < m; k++) rowPtr[from[k]! + 1]!++;
  for (let i = 0; i < n; i++) rowPtr[i + 1]! += rowPtr[i]!;
  const fill = rowPtr.slice(0, n);
  const col = new Int32Array(m);
  const w = new Float32Array(m);
  for (let k = 0; k < m; k++) {
    const at = fill[from[k]!]!++;
    col[at] = to[k]!;
    w[at] = wt[k]!;
  }
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = rowPtr[i]!; k < rowPtr[i + 1]!; k++) sum += w[k]!;
    if (sum > 0) for (let k = rowPtr[i]!; k < rowPtr[i + 1]!; k++) w[k] = w[k]! / sum;
  }
  return { epoch, n, ids, index, isModule, parent, rowPtr, col, w };
}

const DAMPING = 0.85;
const MAX_ITER = 20;
const TOLERANCE = 1e-6;

/**
 * Personalized PageRank (damping 0.85, <= 20 iterations, stop at delta < 1e-6). `personalization`
 * is a weight per node index (need not sum to 1); an empty vector means uniform (global rank).
 * Dangling mass teleports back to the personalization.
 */
export function pageRank(csr: Csr, personalization?: Map<number, number>): Float64Array {
  const { n, rowPtr, col, w } = csr;
  const p = new Float64Array(n);
  let total = 0;
  if (personalization && personalization.size > 0) {
    for (const [i, x] of personalization) {
      p[i] = x;
      total += x;
    }
  }
  if (total <= 0) {
    p.fill(1 / Math.max(n, 1));
  } else {
    for (let i = 0; i < n; i++) p[i] = p[i]! / total;
  }
  let r = new Float64Array(p);
  let next = new Float64Array(n);
  for (let iter = 0; iter < MAX_ITER; iter++) {
    let dangling = 0;
    for (let i = 0; i < n; i++) next[i] = (1 - DAMPING) * p[i]!;
    for (let i = 0; i < n; i++) {
      const ri = r[i]!;
      if (rowPtr[i] === rowPtr[i + 1]) {
        dangling += ri;
        continue;
      }
      const share = DAMPING * ri;
      for (let k = rowPtr[i]!; k < rowPtr[i + 1]!; k++) next[col[k]!]! += share * w[k]!;
    }
    const spill = DAMPING * dangling;
    let delta = 0;
    for (let i = 0; i < n; i++) {
      next[i]! += spill * p[i]!;
      delta += Math.abs(next[i]! - r[i]!);
    }
    [r, next] = [next, r];
    if (delta < TOLERANCE) break;
  }
  return r;
}
