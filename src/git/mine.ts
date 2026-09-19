import type { Graph } from "../db/graph.ts";
import { git } from "./git.ts";

export const MINE_COMMITS = 2000;
/** Commits touching more files than this say nothing about coupling (docs/spec.md §3). */
export const COCHANGE_MAX_FILES = 50;
export const COCHANGE_MIN_SHARED = 3;
const DAY = 86_400;

export interface FileChurn {
  commits: number;
  commits90d: number;
  lastCommitTs: number;
  authors: number;
}

export interface CoChange {
  a: string;
  b: string;
  /** Commits that touched both files. */
  count: number;
}

export interface GitHistory {
  commits: number;
  churn: Map<string, FileChurn>;
  /** Pairs with `count >= 3`, `a < b` by path. */
  pairs: CoChange[];
}

export interface MineOptions {
  limit?: number;
  /** Unix seconds treated as "now" for the 90-day window. */
  now?: number;
}

/**
 * Churn and co-change from one `git log --name-only` pass (last 2,000 commits, merges skipped,
 * commits touching more than 50 files skipped for co-change). Renames are not followed: history
 * belongs to the path it was made under.
 */
export async function mineHistory(root: string, opts: MineOptions = {}): Promise<GitHistory> {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const r = await git(root, [
    "-c", "core.quotepath=off",
    "log", "-n", String(opts.limit ?? MINE_COMMITS), "--no-merges", "--no-renames", "--name-only",
    "--format=%x01%ct%x02%ae",
  ]);
  const empty: GitHistory = { commits: 0, churn: new Map(), pairs: [] };
  if (r.code !== 0) return empty;

  const churn = new Map<string, FileChurn & { emails: Set<string> }>();
  const ids = new Map<string, number>();
  const names: string[] = [];
  const shared = new Map<number, number>();
  let commits = 0;
  for (const chunk of r.stdout.split("\x01")) {
    if (!chunk) continue;
    const lines = chunk.split("\n");
    const [ts, email] = lines[0]!.split("\x02");
    const time = Number(ts);
    commits++;
    const files = [...new Set(lines.slice(1).filter((l) => l !== ""))];
    for (const f of files) {
      let c = churn.get(f);
      if (!c) {
        c = { commits: 0, commits90d: 0, lastCommitTs: 0, authors: 0, emails: new Set() };
        churn.set(f, c);
      }
      c.commits++;
      if (time >= now - 90 * DAY) c.commits90d++;
      if (time > c.lastCommitTs) c.lastCommitTs = time;
      c.emails.add(email ?? "");
    }
    if (files.length < 2 || files.length > COCHANGE_MAX_FILES) continue;
    const idx = files.map((f) => {
      let i = ids.get(f);
      if (i === undefined) {
        i = names.length;
        ids.set(f, i);
        names.push(f);
      }
      return i;
    }).sort((x, y) => x - y);
    for (let i = 0; i < idx.length; i++) {
      for (let j = i + 1; j < idx.length; j++) {
        const key = idx[i]! * 1_048_576 + idx[j]!;
        shared.set(key, (shared.get(key) ?? 0) + 1);
      }
    }
  }
  const pairs: CoChange[] = [];
  for (const [key, count] of shared) {
    if (count < COCHANGE_MIN_SHARED) continue;
    const a = names[Math.floor(key / 1_048_576)]!;
    const b = names[key % 1_048_576]!;
    pairs.push(a < b ? { a, b, count } : { a: b, b: a, count });
  }
  pairs.sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
  const out = new Map<string, FileChurn>();
  for (const [path, c] of churn) out.set(path, { commits: c.commits, commits90d: c.commits90d, lastCommitTs: c.lastCommitTs, authors: c.emails.size });
  return { commits, churn: out, pairs };
}

/** Replace `churn` and `cochange` with `history`, for files that are in the graph. Call in a transaction. */
export function storeHistory(graph: Graph, history: GitHistory): void {
  const ids = new Map<string, number>();
  for (const f of graph.stmt<{ id: number; path: string }, []>("SELECT id, path FROM files").all()) ids.set(f.path, f.id);
  graph.stmt("DELETE FROM churn").run();
  graph.stmt("DELETE FROM cochange").run();
  const insChurn = graph.stmt("INSERT INTO churn (file_id, commits, commits_90d, last_commit_ts, authors) VALUES (?, ?, ?, ?, ?)");
  for (const [path, c] of history.churn) {
    const id = ids.get(path);
    if (id !== undefined) insChurn.run(id, c.commits, c.commits90d, c.lastCommitTs, c.authors);
  }
  const insPair = graph.stmt("INSERT OR REPLACE INTO cochange (file_a, file_b, count, support) VALUES (?, ?, ?, ?)");
  for (const p of history.pairs) {
    const a = ids.get(p.a);
    const b = ids.get(p.b);
    if (a === undefined || b === undefined) continue;
    const support = p.count / Math.min(history.churn.get(p.a)!.commits, history.churn.get(p.b)!.commits);
    insPair.run(Math.min(a, b), Math.max(a, b), p.count, support);
  }
}
