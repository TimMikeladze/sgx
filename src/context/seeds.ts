import type { Graph } from "../db/graph.ts";
import { gitSync } from "../git/git.ts";
import { lookupSymbol } from "../index/handles.ts";
import { findSymbols } from "../index/search.ts";
import type { Csr } from "./csr.ts";

export const SEED_EXPLICIT = 1.0;
export const SEED_WORKING_SET = 0.6;
export const SEED_FTS = 0.4;

const STOPWORDS = new Set(
  "the and for with that this from into how what where when why does did can could should would add fix make use using used get set new all any are was were not but has have had its our out one two you your they them then than also more most some such each per via about over under after before across only just like need needs want wants code file files function functions method methods class classes change changes update updates implement implementation support work works test tests write read run runs bug issue please".split(" "),
);

export interface SeedSet {
  /** Symbol row id -> seed weight (the max over how it was named). */
  weights: Map<number, number>;
  /** Symbol row ids named explicitly (handles, `path#name`, file paths). */
  explicit: Set<number>;
}

/** Non-module symbols of a file, in source order. */
function fileSymbolIds(graph: Graph, path: string, cap: number): number[] {
  return graph
    .stmt<{ id: number }, [string, number]>(
      `SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.kind != 'module' ORDER BY s.start_byte LIMIT ?`,
    )
    .all(path, cap)
    .map((r) => r.id);
}

/** Paths of files changed in the git working tree (tracked changes and untracked files). */
export function workingSetPaths(root: string): string[] {
  const r = gitSync(root, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  if (r.code !== 0) return [];
  const parts = r.stdout.split("\0").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    const code = entry.slice(0, 2);
    out.push(entry.slice(3));
    if (code[0] === "R" || code[0] === "C") i++; // the original path follows
  }
  return out.sort();
}

/**
 * Seeds for a task (docs/spec.md §5.1): handles, `path#name` and file paths named in the text
 * (explicit, 1.0), symbols in files changed in the working tree (0.6), and FTS hits on its words
 * (0.4 x normalised rank).
 */
export function findSeeds(graph: Graph, task: string, opts: { workingSet?: boolean } = {}): SeedSet {
  const weights = new Map<number, number>();
  const explicit = new Set<number>();
  const put = (id: number, w: number, isExplicit = false) => {
    if (w > (weights.get(id) ?? 0)) weights.set(id, w);
    if (isExplicit) explicit.add(id);
  };

  for (const m of task.matchAll(/@[0-9a-hjkmnp-tv-z]{5,}/gi)) {
    const r = lookupSymbol(graph, m[0]);
    if ("symbol" in r) put(r.symbol.id, SEED_EXPLICIT, true);
  }
  for (const m of task.matchAll(/[\w./-]+#[\w.$]+/g)) {
    const r = lookupSymbol(graph, m[0]);
    if ("symbol" in r) put(r.symbol.id, SEED_EXPLICIT, true);
  }
  for (const m of task.matchAll(/[\w./-]*[\w-]\.[A-Za-z]{1,5}\b/g)) {
    const token = m[0].replace(/^\.\//, "");
    const row =
      graph.stmt<{ path: string }, [string]>("SELECT path FROM files WHERE path = ?").get(token) ??
      graph.stmt<{ path: string }, [string]>("SELECT path FROM files WHERE path LIKE ? ESCAPE '\\' ORDER BY path LIMIT 1").get(`%/${token.replace(/[\\%_]/g, "\\$&")}`);
    if (row) {
      const mod = graph.stmt<{ id: number }, [string]>("SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.kind = 'module'").get(row.path);
      if (mod) put(mod.id, SEED_EXPLICIT, true);
      for (const id of fileSymbolIds(graph, row.path, 25)) put(id, SEED_EXPLICIT, true);
    }
  }

  if (opts.workingSet) {
    for (const path of workingSetPaths(graph.root)) for (const id of fileSymbolIds(graph, path, 50)) put(id, SEED_WORKING_SET);
  }

  const words = [...new Set(task.match(/[A-Za-z_$][A-Za-z0-9_$]{2,}/g) ?? [])].filter((w) => !STOPWORDS.has(w.toLowerCase())).slice(0, 12);
  for (const word of words) {
    const lower = word.toLowerCase();
    const hits = findSymbols(graph, word, { limit: 8 }).filter((h) => h.kind !== "module" && (h.name.toLowerCase().includes(lower) || h.qualname.toLowerCase().includes(lower)));
    const row = graph.stmt<{ id: number }, [string]>("SELECT id FROM symbols WHERE handle = ?");
    hits.forEach((h, i) => {
      const id = row.get(h.handle)?.id;
      if (id !== undefined) put(id, SEED_FTS * (1 - i / hits.length));
    });
  }
  return { weights, explicit };
}

/** Seed weights as a personalization map over CSR node indexes. */
export function personalization(csr: Csr, seeds: SeedSet): Map<number, number> {
  const p = new Map<number, number>();
  for (const [id, w] of seeds.weights) {
    const i = id < csr.index.length ? csr.index[id]! : -1;
    if (i >= 0) p.set(i, w);
  }
  return p;
}
