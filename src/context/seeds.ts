import type { Graph } from "../db/graph.ts";
import { gitSync } from "../git/git.ts";
import { lookupSymbol } from "../index/handles.ts";
import { matchConcepts } from "../semantic/query.ts";
import { symbolsOfConcept } from "../semantic/store.ts";
import { stem } from "../terms.ts";
import type { Csr } from "./csr.ts";

export { stem } from "../terms.ts";

export const SEED_EXPLICIT = 1.0;
export const SEED_WORKING_SET = 0.6;
export const SEED_FTS = 0.4;
/**
 * Concept seeds are the weakest evidence there is: the task shares a word with a concept's
 * description, and the judge put this symbol in that concept. That is a hint, not a request, so it
 * ranks below a word match on the symbol itself — measured, after a version that outranked word
 * matches cut overall eval recall from 63% to 29%.
 */
export const SEED_CONCEPT = 0.25;
/** Concept seeds per matched concept: enough to widen the net, not enough to take it over. */
const CONCEPT_SEEDS = 4;

const STOPWORDS = new Set(
  "the and for with that this from into how what where when why which while does did can could should would there their these those are was were not but has have had its our out one two you your they them then than also more most some such each per via about over under after before across only just like need needs want wants get set new all any code file files function functions method methods class classes change changes update updates implement implementation support work works test tests write read run runs bug issue please make use using used".split(" "),
);


/** Identifier terms: split on camelCase, snake_case, dots, slashes and dashes; lowercased and stemmed. */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|[^A-Za-z0-9]+/)) {
    if (part.length < 3 || /^\d+$/.test(part)) continue;
    const lower = part.toLowerCase();
    if (!STOPWORDS.has(lower)) out.push(stem(lower));
  }
  return out;
}

/** Words that name a role rather than a topic; IDF alone under-rates them in a small repo. Stemmed. */
const GENERIC = new Set(["handl", "data", "info", "valu", "item", "result", "object", "process", "manag", "util", "helper", "init"]);
const GENERIC_FACTOR = 0.35;

/** Where a term matched: the symbol's own name, its qualified name (parents), or its file path. */
const W_NAME = 1;
const W_QUAL = 0.5;
const W_PATH = 0.35;
/** A term matching another as a prefix (`resolve` in `resolver`) is worth this much of an exact match. */
const PREFIX_FACTOR = 0.6;
/** Fewest and most FTS-style seeds; a seed must score at least this share of the best one. */
const TEST_FACTOR = 0.5;
/**
 * Prose (Markdown sections, HTML, JSON, YAML) names the same things as the code in more words, so a
 * heading outranks the function it describes; it counts this much of a code match.
 */
const PROSE_FACTOR = 0.5;
const PROSE_LANGS = new Set(["markdown", "html", "json", "yaml"]);
const TEST_PATH = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[a-z]+$|_test\.(py|go)$|(^|\/)test_[^/]*\.py$/;
const MIN_SHARE = 0.3;
const MAX_TERM_SEEDS = 20;
const MAX_QUERY_TERMS = 16;

interface TermIndex {
  epoch: number;
  ids: number[];
  /** Symbol names as written. */
  raw: string[];
  /** Lowercased name without underscores -> symbol indexes. */
  byName: Map<string, number[]>;
  /** term -> symbol indexes, per location. */
  name: Map<string, number[]>;
  qual: Map<string, number[]>;
  path: Map<string, number[]>;
  vocab: string[];
  /** Symbols in test files: they name the same things as the code, so they rank below it. */
  tests: Set<number>;
  /** Symbols in prose files. */
  prose: Set<number>;
}

const termIndexes = new WeakMap<Graph, TermIndex>();

/** Inverted index of name, qualname and path terms of every non-module symbol, built once per epoch. */
function termIndex(graph: Graph): TermIndex {
  const epoch = graph.epoch();
  const cached = termIndexes.get(graph);
  if (cached && cached.epoch === epoch) return cached;
  const rows = graph
    .stmt<{ id: number; name: string; qualname: string; path: string; lang: string }, []>(
      "SELECT s.id, s.name, s.qualname, f.path, f.lang FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.kind != 'module' ORDER BY s.id",
    )
    .all();
  const idx: TermIndex = { epoch, ids: [], raw: [], byName: new Map(), name: new Map(), qual: new Map(), path: new Map(), vocab: [], tests: new Set(), prose: new Set() };
  const pathTerms = new Map<string, string[]>();
  const add = (m: Map<string, number[]>, t: string, i: number) => {
    const list = m.get(t);
    if (list) list.push(i);
    else m.set(t, [i]);
  };
  rows.forEach((r, i) => {
    idx.ids.push(r.id);
    const flat = r.name.toLowerCase().replaceAll("_", "");
    idx.raw.push(r.name);
    add(idx.byName, flat, i);
    if (TEST_PATH.test(r.path)) idx.tests.add(i);
    if (PROSE_LANGS.has(r.lang)) idx.prose.add(i);
    const own = new Set(terms(r.name));
    for (const t of own) add(idx.name, t, i);
    for (const t of new Set(terms(r.qualname))) if (!own.has(t)) add(idx.qual, t, i);
    let pt = pathTerms.get(r.path);
    if (!pt) pathTerms.set(r.path, (pt = [...new Set(terms(r.path))]));
    for (const t of pt) add(idx.path, t, i);
  });
  idx.vocab = [...new Set([...idx.name.keys(), ...idx.qual.keys(), ...idx.path.keys()])].sort();
  termIndexes.set(graph, idx);
  return idx;
}

/**
 * Symbols a task's words point at (docs/spec.md §5.1): each distinct query term scores a symbol by the
 * best place it matches (name 1, qualname 0.5, path 0.35; prefix matches x0.6) times an IDF over the
 * repo's terms at that place, so `handle` or `data` count little and `binding` a lot. A word that is a compound
 * symbol's whole name (`findSeeds`) counts that name's terms again; symbols in test files count half. Returns (symbol id, score) for the best few, best first.
 */
export function scoreTerms(graph: Graph, task: string): { id: number; score: number }[] {
  const idx = termIndex(graph);
  const n = idx.ids.length;
  if (n === 0) return [];
  const words = [...new Set(task.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [])];
  const queryTerms = [...new Set(words.flatMap(terms))].slice(0, MAX_QUERY_TERMS);
  if (queryTerms.length === 0) return [];
  // A word that is a symbol's whole name (`findSeeds`, `make_person`, `pagerank` for pageRank) is a strong hit,
  // unless both are a single term (`resolve`): that is only the ordinary exact term match.
  const wholeNames = new Map(words.filter((w) => w.length >= 4 && !STOPWORDS.has(w.toLowerCase())).map((w) => [w.toLowerCase().replaceAll("_", ""), terms(w).length > 1] as const));
  const idf = (df: number) => Math.log(1 + n / Math.max(1, df));

  const score = new Map<number, number>();
  for (const q of queryTerms) {
    const best = new Map<number, number>();
    const credit = (m: Map<string, number[]>, v: string, w: number) => {
      const list = m.get(v);
      if (!list) return;
      const value = w * idf(list.length);
      for (const i of list) if (value > (best.get(i) ?? 0)) best.set(i, value);
    };
    for (const v of idx.vocab) {
      let factor = 0;
      if (v === q) factor = 1;
      else if ((q.length >= 4 && v.startsWith(q)) || (v.length >= 4 && q.startsWith(v))) factor = PREFIX_FACTOR;
      if (factor === 0) continue;
      credit(idx.name, v, W_NAME * factor);
      credit(idx.qual, v, W_QUAL * factor);
      credit(idx.path, v, W_PATH * factor);
    }
    const scale = GENERIC.has(q) ? GENERIC_FACTOR : 1;
    for (const [i, v] of best) score.set(i, (score.get(i) ?? 0) + v * scale);
  }
  for (const [word, compound] of wholeNames) {
    for (const i of idx.byName.get(word) ?? []) {
      const own = terms(idx.raw[i]!);
      if (!compound && own.length < 2) continue;
      // The name's own terms count again (and count at all when the word was one unsplit term).
      const bonus = own.reduce((sum, t) => sum + W_NAME * idf(idx.name.get(t)?.length ?? 1), 0);
      score.set(i, (score.get(i) ?? 0) + bonus);
    }
  }
  for (const [i, v] of score) score.set(i, v * (idx.tests.has(i) ? TEST_FACTOR : 1) * (idx.prose.has(i) ? PROSE_FACTOR : 1));

  const ranked = [...score].map(([i, s]) => ({ id: idx.ids[i]!, score: s })).sort((a, b) => b.score - a.score || a.id - b.id);
  const top = ranked[0]?.score ?? 0;
  return ranked.filter((r) => r.score >= top * MIN_SHARE).slice(0, MAX_TERM_SEEDS);
}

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
 * (explicit, 1.0), symbols in files changed in the working tree (0.6), and symbols its words match
 * (0.4 x score / best score, see `scoreTerms`).
 */
export function findSeeds(graph: Graph, task: string, opts: { workingSet?: boolean; semantic?: boolean } = {}): SeedSet {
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

  if (opts.semantic !== false) for (const { id, confidence } of conceptSeeds(graph, task)) put(id, SEED_CONCEPT * confidence);

  const scored = scoreTerms(graph, task);
  for (const h of scored) put(h.id, SEED_FTS * (h.score / scored[0]!.score));
  return { weights, explicit };
}

/**
 * Symbols the semantic layer says are about this task. Silent on an unenriched repository, so the
 * packer behaves exactly as it did before `sgx enrich` was ever run.
 */
function conceptSeeds(graph: Graph, task: string): { id: number; confidence: number }[] {
  const out: { id: number; confidence: number }[] = [];
  // Only a concept the task really points at, which is what a strong match means: its own name, or
  // enough of the description to be evidence rather than one word brushing it.
  for (const match of matchConcepts(graph, task, 1).filter((m) => m.strength === "strong")) {
    for (const hit of symbolsOfConcept(graph, match.concept, { limit: CONCEPT_SEEDS })) {
      const row = graph.stmt<{ id: number }, [string]>("SELECT id FROM symbols WHERE handle = ?").get(hit.handle);
      if (row) out.push({ id: row.id, confidence: hit.confidence });
    }
  }
  return out;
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
