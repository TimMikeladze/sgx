/**
 * The atlas layout (docs/v2/design.md, "People"). Pure, so the page lays the atlas out for the
 * shape of the box it is drawn in: a wide box gets more columns, a tall one fewer.
 */
export interface LayoutNode {
  key: string;
  x: number;
  y: number;
  rank: number;
}

export interface Layout {
  nodes: LayoutNode[];
  width: number;
  height: number;
  nodeW: number;
  nodeH: number;
}

export const NODE_W = 196;
// Tall enough for a title, two lines of description and a footer at the zoom a 13-area map gets beside the side panels.
export const NODE_H = 100;
const GAP_X = 64;
const GAP_Y = 26;
const MAX_COLUMNS = 5;
/** What one area over an even column share costs, against 100 for an arrow inside a column. */
export const TALL_COST = 150;

/**
 * A small Sugiyama layout: break cycles by dropping the lighter edge of each back edge found in a
 * DFS, rank by longest path so importers sit left of what they import, then order each column by
 * the barycenter of its neighbours. Enough for the few dozen areas a repository has.
 */
export function layered(keys: string[], edges: { from: string; to: string; count: number }[], maxColumns = MAX_COLUMNS): Layout {
  const out = new Map<string, { to: string; w: number }[]>();
  for (const k of keys) out.set(k, []);
  for (const e of edges) if (out.has(e.from) && out.has(e.to)) out.get(e.from)!.push({ to: e.to, w: e.count });
  const state = new Map<string, 0 | 1 | 2>();
  const dag = new Map<string, string[]>(keys.map((k) => [k, []]));
  const visit = (v: string): void => {
    state.set(v, 1);
    for (const { to } of [...out.get(v)!].sort((a, b) => b.w - a.w)) {
      const s = state.get(to) ?? 0;
      if (s === 1) continue; // back edge: dropped for ranking
      dag.get(v)!.push(to);
      if (s === 0) visit(to);
    }
    state.set(v, 2);
  };
  const order = [...keys].sort((a, b) => out.get(b)!.length - out.get(a)!.length);
  for (const k of order) if (!state.get(k)) visit(k);
  const rank = new Map<string, number>(keys.map((k) => [k, 0]));
  const indeg = new Map<string, number>(keys.map((k) => [k, 0]));
  for (const tos of dag.values()) for (const t of tos) indeg.set(t, indeg.get(t)! + 1);
  const queue = keys.filter((k) => indeg.get(k) === 0);
  while (queue.length) {
    const v = queue.shift()!;
    for (const t of dag.get(v)!) {
      rank.set(t, Math.max(rank.get(t)!, rank.get(v)! + 1));
      indeg.set(t, indeg.get(t)! - 1);
      if (indeg.get(t) === 0) queue.push(t);
    }
  }
  // An isolated area has nothing to say about its rank; park it in the last column.
  const linked = new Set(edges.flatMap((e) => [e.from, e.to]));
  const maxRank = Math.max(0, ...rank.values());
  for (const k of keys) if (!linked.has(k)) rank.set(k, maxRank + (maxRank > 0 ? 1 : 0));
  // Long dependency chains make a ribbon; group consecutive ranks into a few columns so the atlas
  // fits a screen. An edge inside one column has to loop around its side, so the cut points are the
  // ones that leave the fewest edges inside a column, then the ones that keep columns even.
  const top = Math.max(0, ...rank.values());
  const bins = Math.max(1, Math.min(maxColumns, top + 1, keys.length));
  const column = columnsOfRanks(top + 1, bins, keys.map((k) => rank.get(k)!), edges.filter((e) => rank.has(e.from) && rank.has(e.to)).map((e) => [rank.get(e.from)!, rank.get(e.to)!] as const));
  // Within a column, earlier ranks sit higher: an import between two areas of one column then points
  // down, the way it points right between columns.
  const level = new Map(rank);
  for (const k of keys) rank.set(k, column[rank.get(k)!]!);
  const columns = new Map<number, string[]>();
  for (const k of keys) columns.set(rank.get(k)!, [...(columns.get(rank.get(k)!) ?? []), k]);
  const ranks = [...columns.keys()].sort((a, b) => a - b);
  const pos = new Map<string, number>();
  for (const r of ranks) columns.get(r)!.forEach((k, i) => pos.set(k, i));
  const neighbours = new Map<string, string[]>(keys.map((k) => [k, []]));
  for (const e of edges) {
    neighbours.get(e.from)?.push(e.to);
    neighbours.get(e.to)?.push(e.from);
  }
  for (let sweep = 0; sweep < 8; sweep++) {
    for (const r of sweep % 2 ? [...ranks].reverse() : ranks) {
      const col = columns.get(r)!;
      const bc = new Map(col.map((k) => {
        const ns = neighbours.get(k)!.filter((n) => rank.get(n) !== r);
        return [k, ns.length ? ns.reduce((s, n) => s + pos.get(n)!, 0) / ns.length : pos.get(k)!];
      }));
      col.sort((a, b) => bc.get(a)! - bc.get(b)!);
      // An importer sits above what it imports in the same column, so that arrow points down; other
      // boxes keep the order that crosses fewest lines.
      for (let pass = 0; pass < col.length; pass++) {
        let moved = false;
        for (const e of edges) {
          const i = col.indexOf(e.from);
          const j = col.indexOf(e.to);
          if (i > j && j >= 0 && level.get(e.from)! < level.get(e.to)!) {
            col.splice(i, 1);
            col.splice(j, 0, e.from);
            moved = true;
          }
        }
        if (!moved) break;
      }
      col.forEach((k, i) => pos.set(k, i));
    }
  }
  const tallest = Math.max(1, ...[...columns.values()].map((c) => c.length));
  const height = tallest * (NODE_H + GAP_Y) - GAP_Y;
  const nodes: LayoutNode[] = [];
  ranks.forEach((r, ci) => {
    const col = columns.get(r)!;
    const offset = (height - (col.length * (NODE_H + GAP_Y) - GAP_Y)) / 2;
    col.forEach((key, i) => nodes.push({ key, rank: ci, x: ci * (NODE_W + GAP_X), y: offset + i * (NODE_H + GAP_Y) }));
  });
  return { nodes, width: ranks.length * (NODE_W + GAP_X) - GAP_X, height, nodeW: NODE_W, nodeH: NODE_H };
}

/**
 * The edges no longer path already implies: drop A→C when A reaches C another way. On an import
 * graph this leaves the layering, which is what a reader of the atlas at rest needs. Cycles are
 * collapsed first (Tarjan), since inside one every edge is implied by the others: edges within a
 * cycle are all kept, and between two groups the heaviest edge stands for the rest.
 */
export function transitiveReduction<E extends { from: string; to: string; count?: number }>(edges: E[]): E[] {
  const nodes = [...new Set(edges.flatMap((e) => [e.from, e.to]))];
  const out = new Map<string, string[]>(nodes.map((n) => [n, []]));
  for (const e of edges) out.get(e.from)!.push(e.to);
  // Tarjan's strongly connected components.
  const comp = new Map<string, number>();
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const on = new Set<string>();
  let counter = 0;
  let comps = 0;
  const strong = (v: string): void => {
    index.set(v, counter);
    low.set(v, counter++);
    stack.push(v);
    on.add(v);
    for (const w of out.get(v)!) {
      if (!index.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) === index.get(v)) {
      for (;;) {
        const w = stack.pop()!;
        on.delete(w);
        comp.set(w, comps);
        if (w === v) break;
      }
      comps++;
    }
  };
  for (const n of nodes) if (!index.has(n)) strong(n);
  // The condensed graph is acyclic, so its reduction is unique.
  const between = new Map<string, E>();
  const cout = new Map<number, Set<number>>();
  for (const e of edges) {
    const a = comp.get(e.from)!;
    const b = comp.get(e.to)!;
    if (a === b) continue;
    const k = `${a}>${b}`;
    const cur = between.get(k);
    if (!cur || (e.count ?? 1) > (cur.count ?? 1)) between.set(k, e);
    if (!cout.has(a)) cout.set(a, new Set());
    cout.get(a)!.add(b);
  }
  const implied = (from: number, to: number): boolean => {
    const seen = new Set([from]);
    const todo = [...(cout.get(from) ?? [])].filter((t) => t !== to);
    while (todo.length) {
      const v = todo.pop()!;
      if (v === to) return true;
      if (seen.has(v)) continue;
      seen.add(v);
      todo.push(...(cout.get(v) ?? []));
    }
    return false;
  };
  const keep = new Set<E>(edges.filter((e) => comp.get(e.from) === comp.get(e.to)));
  for (const [k, e] of between) {
    const [a, b] = k.split(">").map(Number) as [number, number];
    if (!implied(a, b)) keep.add(e);
  }
  return edges.filter((e) => keep.has(e));
}

/**
 * Split ranks 0..n-1 into `bins` runs of consecutive ranks. Minimises the edges whose two ends land in
 * one run, then how far the tallest run exceeds an even share. Returns the run for each rank.
 */
export function columnsOfRanks(n: number, bins: number, nodeRanks: number[], edgeRanks: readonly (readonly [number, number])[], tall = TALL_COST): number[] {
  const size = Array.from({ length: n }, (_, r) => nodeRanks.filter((x) => x === r).length);
  const even = Math.ceil(nodeRanks.length / bins);
  const cost = (i: number, j: number): number => {
    let inside = 0;
    for (const [a, b] of edgeRanks) if (a >= i && a <= j && b >= i && b <= j) inside++;
    let height = 0;
    for (let r = i; r <= j; r++) height += size[r]!;
    return inside * 100 + tall * Math.max(0, height - even) ** 2;
  };
  // best[b][j]: the cheapest split of ranks 0..j-1 into b runs.
  const best = Array.from({ length: bins + 1 }, () => Array<number>(n + 1).fill(Number.POSITIVE_INFINITY));
  const cut = Array.from({ length: bins + 1 }, () => Array<number>(n + 1).fill(0));
  best[0]![0] = 0;
  for (let b = 1; b <= bins; b++)
    for (let j = b; j <= n; j++)
      for (let i = b - 1; i < j; i++) {
        const c = best[b - 1]![i]! + cost(i, j - 1);
        if (c < best[b]![j]!) {
          best[b]![j] = c;
          cut[b]![j] = i;
        }
      }
  const out = Array<number>(n).fill(0);
  for (let b = bins, j = n; b > 0; b--) {
    const i = cut[b]![j]!;
    for (let r = i; r < j; r++) out[r] = b - 1;
    j = i;
  }
  return out;
}

/** The column count whose drawing is closest in shape to a `width` × `height` box. */
export function columnsFor(n: number, width: number, height: number): number {
  let best = 1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let c = 1; c <= Math.min(7, n); c++) {
    const gw = c * (NODE_W + GAP_X) - GAP_X;
    const gh = Math.ceil(n / c) * (NODE_H + GAP_Y) - GAP_Y;
    const score = Math.abs(Math.log(gw / gh) - Math.log(width / Math.max(1, height)));
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  // Fewer columns than a dependency chain has levels folds the chain into loops down a column's
  // side; about four areas a column is the most the atlas folds before that costs more than width.
  return Math.max(2, Math.min(4, Math.ceil(n / 4)), best);
}
