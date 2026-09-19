import type { Graph } from "../db/graph.ts";

export const DEFAULT_LIMIT = 20;

export interface Hotspot {
  path: string;
  /** normalised churn_90d x complexity x ln(1 + fan-in). */
  score: number;
  /** Commits in the last 90 days, and in the mined history. */
  churn90d: number;
  commits: number;
  /** Sum of the file's symbol complexities. */
  complexity: number;
  /** Distinct other non-test files with an edge into this file. */
  fanIn: number;
  loc: number;
}

/**
 * Files ranked by churn x complexity x fan-in (docs/spec.md §6). Churn is normalised by the busiest
 * file's 90-day commit count. Test files are left out; ties break by path, so the order is deterministic.
 */
export function hotspots(graph: Graph, limit = DEFAULT_LIMIT): Hotspot[] {
  const rows = graph
    .stmt<{ path: string; loc: number; commits: number; c90: number; complexity: number; fan_in: number }, []>(
      `SELECT f.path, f.loc, coalesce(c.commits, 0) AS commits, coalesce(c.commits_90d, 0) AS c90,
              coalesce((SELECT sum(complexity) FROM symbols WHERE file_id = f.id AND kind != 'module'), 0) AS complexity,
              (SELECT count(DISTINCT s2.file_id) FROM edges e JOIN symbols d ON d.id = e.dst JOIN symbols s2 ON s2.id = e.src JOIN files sf ON sf.id = s2.file_id
                WHERE d.file_id = f.id AND s2.file_id != f.id AND e.kind != 'tests' AND sf.is_test = 0) AS fan_in
       FROM files f LEFT JOIN churn c ON c.file_id = f.id WHERE f.is_test = 0 AND f.lang != ''`,
    )
    .all();
  const maxChurn = Math.max(1, ...rows.map((r) => r.c90));
  const out: Hotspot[] = rows.map((r) => ({
    path: r.path,
    score: Math.round((r.c90 / maxChurn) * r.complexity * Math.log(1 + r.fan_in) * 1000) / 1000,
    churn90d: r.c90,
    commits: r.commits,
    complexity: r.complexity,
    fanIn: r.fan_in,
    loc: r.loc,
  }));
  out.sort((a, b) => b.score - a.score || b.churn90d - a.churn90d || b.complexity - a.complexity || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out.slice(0, limit);
}

/** One line per file: `score  path  churn90d N (M total) · complexity C · fan-in F`. */
export function renderHotspots(rows: Hotspot[]): string {
  if (rows.length === 0) return "no files";
  const sw = Math.max(...rows.map((r) => r.score.toFixed(2).length));
  const pw = Math.max(...rows.map((r) => r.path.length));
  return rows.map((r) => `${r.score.toFixed(2).padStart(sw)}  ${r.path.padEnd(pw)}  churn ${r.churn90d} in 90d (${r.commits} total) · complexity ${r.complexity} · fan-in ${r.fanIn}`).join("\n");
}
