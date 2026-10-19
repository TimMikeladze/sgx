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

export const NODE_W = 232;
export const NODE_H = 76;
const GAP_X = 96;
const GAP_Y = 26;
const MAX_COLUMNS = 5;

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
  // Long dependency chains make a ribbon; bin ranks into a few columns so the atlas fits a screen.
  // Columns take equal shares of the areas in rank order, which keeps importers left of what they import.
  const top = Math.max(0, ...rank.values());
  const bins = Math.max(1, Math.min(maxColumns, top + 1, keys.length));
  const per = Math.ceil(keys.length / bins);
  [...keys]
    .sort((a, b) => rank.get(a)! - rank.get(b)! || out.get(b)!.length - out.get(a)!.length || a.localeCompare(b))
    .forEach((k, i) => rank.set(k, Math.floor(i / per)));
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
  return Math.max(2, best);
}
