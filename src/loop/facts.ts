/**
 * Graph → facts. Everything a hunt can know exactly, before any model is asked.
 *
 * `docs/jev-harness.md` §3: a policy question exists only where no exact answer does. This module
 * is the "exact" side — candidates, coverage, drift, churn — and it never calls a model.
 */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { check, type Finding } from "../analysis/check.ts";
import { changedSymbols, symbolsByIds, symbolsOfFiles, workingChanges, type SymLite } from "../analysis/diff.ts";
import { resolveTargets } from "../analysis/impact.ts";
import type { Graph } from "../db/graph.ts";
import type { Probe } from "./bisect.ts";
import { buildProbes, refsIn, testCases } from "./probes.ts";

/** How a candidate got into the set. Earlier kinds are stronger evidence. */
export type Origin = "seed" | "case" | "frame" | "tested" | "changed" | "dependency";

const ORIGIN_WEIGHT: Record<Origin, number> = { seed: 1, case: 0.95, frame: 0.9, tested: 0.85, changed: 0.7, dependency: 0.35 };

/** Origins strongest first, derived from the weights so the two can never disagree. */
const ORIGIN_ORDER: Origin[] = (Object.keys(ORIGIN_WEIGHT) as Origin[]).sort((a, b) => ORIGIN_WEIGHT[b] - ORIGIN_WEIGHT[a]);

/**
 * Languages a hunt does not look for a culprit in. A prose or data file can certainly be wrong,
 * but it cannot produce a runtime symptom, and a working tree full of edited Markdown would
 * otherwise crowd out every function.
 */
export const PROSE_LANGS = new Set(["markdown", "html", "json", "yaml"]);

/**
 * `check` rules that point at a defect. The rest (a stale document, an untested symbol, an open
 * pull request) are worth reporting and say nothing about which symbol is failing now.
 */
export const DEFECT_RULES = new Set(["removed-export", "signature-changed", "cycle", "rule"]);

export interface Candidate {
  id: number;
  handle: string;
  qualname: string;
  kind: string;
  path: string;
  line: number;
  signature: string;
  /** Why it is in the set, strongest reason first. */
  origins: Origin[];
  /** `check` findings on this symbol or its file. */
  drift: string[];
  /** Test files that cover it, from the graph's `tests` edges. */
  tests: string[];
  /** Commits touching its file in the mined history; 0 when history is not indexed. */
  churn: number;
  /** The symbol's own source, clipped: what a judge needs to say whether it could fail this way. */
  source: string;
  /**
   * The facts-only prior, before any judgement: origin strength, raised by drift and churn.
   * Unnormalized on purpose — `normalize` in `bisect.ts` owns that.
   */
  weight: number;
}

export interface HuntFacts {
  symptom: string;
  candidates: Candidate[];
  probes: Probe[];
  /** Contract drift against HEAD, whether or not it landed on a candidate. */
  drift: Finding[];
  /** Files the working tree changed. */
  changedFiles: string[];
  epoch: number;
  /** Candidates dropped by the cap, worst first by weight. */
  dropped: number;
}

export interface FactOptions {
  /** Explicit seeds: handles, `path#name`, bare names or file paths. */
  seeds?: string[];
  /** Seed from the working tree's changes (default true). */
  workingSet?: boolean;
  /** Also pull in what the seeds call, one hop out (default true). */
  dependencies?: boolean;
  /** Most candidates to carry. Default 24. */
  limit?: number;
  /** Split test files into per-case probes (default true). */
  cases?: boolean;
  /** Attach each candidate's clipped source (default true). */
  source?: boolean;
}

export const DEFAULT_LIMIT = 24;
/** Characters of source carried per candidate. Enough to judge by, small enough to batch 24 of them. */
export const SOURCE_BUDGET = 600;

/** `src/auth/login.ts:42`, `at foo (src/auth/login.ts:42:7)`, `File "app/main.py", line 42`. */
const FRAME_PATTERNS = [
  /([\w./\\-]+\.[a-z]{1,4}):(\d+)(?::\d+)?/g,
  /File "([^"]+)", line (\d+)/g,
];

/** Paths and lines a stack trace or error message names, in the order they appear. */
export function stackFrames(text: string): { path: string; line: number }[] {
  const out: { path: string; line: number }[] = [];
  const seen = new Set<string>();
  for (const pattern of FRAME_PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      const path = m[1]!.replace(/^\.\//, "");
      const line = Number(m[2]);
      const key = `${path}:${line}`;
      if (!Number.isFinite(line) || seen.has(key)) continue;
      seen.add(key);
      out.push({ path, line });
    }
  }
  return out;
}

/** Extensions a symptom can name and mean "code that runs". */
const CODE_FILE = /\b([\w./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|cs|java|php|rb|lua|sql|rkt))\b/g;

/** Files a symptom names, whether or not it gives a line: `bisect.test.ts`, `src/auth/login.ts`. */
export function namedFiles(text: string): string[] {
  return [...new Set([...text.matchAll(CODE_FILE)].map((m) => m[1]!.replace(/^\.\//, "")))];
}

/**
 * Indexed paths for the names a symptom used. A bare basename matches any file ending in it, which
 * is how people actually name a failing test.
 */
export function resolveNamed(graph: Graph, names: string[]): string[] {
  if (names.length === 0) return [];
  const out = new Set<string>();
  for (const name of names) {
    for (const row of graph
      .stmt<{ path: string }, [string, string]>("SELECT path FROM files WHERE path = ? OR path LIKE ? ORDER BY length(path) LIMIT 8")
      .all(name, `%/${name}`)) {
      out.add(row.path);
    }
  }
  return [...out];
}

/**
 * What the tests in these files cover. A symptom that names a failing test is pointing at the code
 * under it, not at the test.
 */
export function subjectsOfTests(graph: Graph, paths: string[]): SymLite[] {
  if (paths.length === 0) return [];
  const rows = graph
    .stmt<{ dst: number }, [string]>(
      `SELECT DISTINCT e.dst FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
       WHERE e.kind = 'tests' AND f.path IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(paths));
  return symbolsByIds(graph, rows.map((r) => r.dst));
}

/** Quoted strings in a symptom: how a failing test case is named. */
export function namedCases(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/['"`]([^'"`\n]{6,120})['"`]/g)) out.add(m[1]!.trim());
  return [...out];
}

/** The innermost indexed symbol covering each frame. Frames in unindexed files are skipped. */
export function symbolsAtFrames(graph: Graph, frames: { path: string; line: number }[]): SymLite[] {
  if (frames.length === 0) return [];
  const syms = symbolsOfFiles(graph, [...new Set(frames.map((f) => f.path))]);
  const out: SymLite[] = [];
  for (const frame of frames) {
    const hits = syms.filter((s) => s.path === frame.path && s.kind !== "module" && s.startLine <= frame.line && s.endLine >= frame.line);
    // Innermost: the shortest span wins.
    const best = hits.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
    if (best) out.push(best);
  }
  return out;
}

/** What these symbols depend on, one hop out along call/reference/import edges. */
export function dependenciesOf(graph: Graph, ids: number[]): SymLite[] {
  if (ids.length === 0) return [];
  const rows = graph
    .stmt<{ dst: number }, [string]>(
      `SELECT DISTINCT e.dst FROM edges e
       WHERE e.kind IN ('calls','references','imports') AND e.src IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids));
  const next = rows.map((r) => r.dst).filter((id) => !ids.includes(id));
  return symbolsByIds(graph, next);
}

/** Test files covering each symbol id, from the graph's `tests` edges. */
export function coverage(graph: Graph, ids: number[]): Map<number, string[]> {
  const out = new Map<number, string[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return out;
  for (const row of graph
    .stmt<{ dst: number; path: string }, [string]>(
      `SELECT DISTINCT e.dst AS dst, f.path AS path FROM edges e
       JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
       WHERE e.kind = 'tests' AND e.dst IN (SELECT value FROM json_each(?)) ORDER BY f.path`,
    )
    .all(JSON.stringify(ids))) {
    out.get(row.dst)?.push(row.path);
  }
  return out;
}

/** The language of each file path, for the candidates' files. */
export function langsOf(graph: Graph, paths: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (paths.length === 0) return out;
  for (const row of graph
    .stmt<{ path: string; lang: string }, [string]>("SELECT path, lang FROM files WHERE path IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(paths))) {
    out.set(row.path, row.lang);
  }
  return out;
}

/** Commits touching each path in the mined history. Empty when `sgx index` has not mined git. */
export function churnOf(graph: Graph, paths: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (paths.length === 0) return out;
  for (const row of graph
    .stmt<{ path: string; commits: number }, [string]>(
      `SELECT f.path AS path, c.commits AS commits FROM churn c JOIN files f ON f.id = c.file_id
       WHERE f.path IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(paths))) {
    out.set(row.path, row.commits);
  }
  return out;
}

/** File text for the candidates' files, read once. Unreadable files are simply absent. */
async function readSources(paths: string[], root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  await Promise.all(
    paths.map(async (path) => {
      try {
        out.set(path, await readFile(join(root, path), "utf8"));
      } catch {
        // A candidate whose file has since moved still gets judged on its signature.
      }
    }),
  );
  return out;
}

/** The symbol's own lines, clipped to `SOURCE_BUDGET`. */
export function sliceSource(text: string | undefined, startLine: number, endLine: number): string {
  if (!text) return "";
  const body = text.split("\n").slice(Math.max(0, startLine - 1), endLine).join("\n");
  return body.length <= SOURCE_BUDGET ? body : `${body.slice(0, SOURCE_BUDGET)}\n… ${body.length - SOURCE_BUDGET} more characters`;
}

/**
 * The symbols a quoted, failing test case references. The case's line range comes from the file's
 * own text and the references from the `refs` the indexer recorded, which is the same attribution
 * `probes.ts` uses to build a case-level probe.
 */
export function symbolsInNamedCases(
  graph: Graph,
  root: string,
  testPaths: ReadonlySet<string>,
  quoted: readonly string[],
  subjects: readonly SymLite[],
): SymLite[] {
  if (quoted.length === 0 || testPaths.size === 0) return [];
  const byName = new Map<string, SymLite[]>();
  for (const s of subjects) {
    for (const name of [s.qualname, s.qualname.split(".").at(-1) ?? ""]) {
      if (!name) continue;
      (byName.get(name) ?? byName.set(name, []).get(name)!).push(s);
    }
  }
  const lower = quoted.map((q) => q.toLowerCase());
  const out: SymLite[] = [];
  for (const path of testPaths) {
    let text = "";
    try {
      text = readFileSync(join(root, path), "utf8");
    } catch {
      continue;
    }
    const refs = refsIn(graph, path);
    for (const c of testCases(text, path)) {
      const name = c.name.toLowerCase();
      if (!lower.some((q) => q === name || q.includes(name) || name.includes(q))) continue;
      for (const ref of refs) {
        if (ref.line < c.startLine || ref.line > c.endLine) continue;
        out.push(...(byName.get(ref.name) ?? []));
      }
    }
  }
  return out;
}

/** Everything the graph knows about this symptom. No model is called. */
export async function gatherFacts(graph: Graph, root: string, symptom: string, opts: FactOptions = {}): Promise<HuntFacts> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const byId = new Map<number, { sym: SymLite; origins: Set<Origin> }>();
  const add = (sym: SymLite, origin: Origin) => {
    const found = byId.get(sym.id);
    if (found) found.origins.add(origin);
    else byId.set(sym.id, { sym, origins: new Set([origin]) });
  };

  if (opts.seeds?.length) {
    const found = resolveTargets(graph, opts.seeds);
    if ("symbols" in found) for (const s of found.symbols) add(s, "seed");
  }
  for (const s of symbolsAtFrames(graph, stackFrames(symptom))) add(s, "frame");

  // A file the symptom names. A named test file means the code it covers; any other named file
  // means the symbols in it.
  const named = resolveNamed(graph, namedFiles(symptom));
  if (named.length > 0) {
    const inNamed = symbolsOfFiles(graph, named);
    const testPaths = new Set(inNamed.filter((s) => s.isTest).map((s) => s.path));
    const subjects = subjectsOfTests(graph, [...testPaths]);
    for (const s of subjects) add(s, "tested");
    for (const s of inNamed) if (!testPaths.has(s.path) && s.kind !== "module") add(s, "frame");
    // A quoted case name is the sharpest thing a symptom carries: whatever that one case touches
    // outranks everything else its file happens to cover. Without this, a test file with fifty
    // subjects buries the handful the failing case actually exercises.
    for (const s of symbolsInNamedCases(graph, root, testPaths, namedCases(symptom), subjects)) add(s, "case");
  }

  const changes = opts.workingSet === false ? [] : await workingChanges(root);
  for (const s of changedSymbols(graph, changes)) add(s, "changed");

  if (opts.dependencies !== false) {
    for (const s of dependenciesOf(graph, [...byId.keys()])) add(s, "dependency");
  }

  // Prose and data files are dropped before anything is judged: a hunt looks for code that runs.
  const langs = langsOf(graph, [...new Set([...byId.values()].map((c) => c.sym.path))]);
  for (const [id, entry] of byId) if (PROSE_LANGS.has(langs.get(entry.sym.path) ?? "")) byId.delete(id);

  const drift = (await check(graph, { mode: "diff" })).findings;
  const driftByPath = new Map<string, string[]>();
  for (const f of drift) {
    if (!DEFECT_RULES.has(f.rule)) continue;
    (driftByPath.get(f.path) ?? driftByPath.set(f.path, []).get(f.path)!).push(f.rule);
  }

  const ids = [...byId.keys()];
  const covers = coverage(graph, ids);
  const sources = opts.source === false ? new Map<string, string>() : await readSources([...new Set([...byId.values()].map((c) => c.sym.path))], root);
  const churn = churnOf(graph, [...new Set([...byId.values()].map((c) => c.sym.path))]);
  const maxChurn = Math.max(1, ...churn.values());

  const all: Candidate[] = [...byId.values()]
    .map(({ sym, origins }) => {
      const ordered = ORIGIN_ORDER.filter((o) => origins.has(o));
      const strongest = ordered[0] ?? "dependency";
      const symDrift = (driftByPath.get(sym.path) ?? []).slice(0, 4);
      const commits = churn.get(sym.path) ?? 0;
      return {
        id: sym.id,
        handle: sym.handle,
        qualname: sym.qualname,
        kind: sym.kind,
        path: sym.path,
        line: sym.startLine,
        signature: sym.signature,
        origins: ordered,
        drift: symDrift,
        tests: covers.get(sym.id) ?? [],
        churn: commits,
        source: sliceSource(sources.get(sym.path), sym.startLine, sym.endLine),
        // Origin dominates: the bonuses are bounded below the smallest gap between two origins,
        // so drift and churn only order candidates that share one. A working tree with four
        // hundred edited symbols must not push aside the one the symptom named.
        weight: ORIGIN_WEIGHT[strongest] + 0.015 * Math.min(2, symDrift.length) + 0.01 * (commits / maxChurn),
      } satisfies Candidate;
    })
    .sort((a, b) => b.weight - a.weight || a.handle.localeCompare(b.handle));

  const candidates = all.slice(0, limit);
  const probes = await buildProbes(root, graph, candidates, opts.cases !== false);

  return {
    symptom,
    candidates,
    probes,
    drift,
    changedFiles: changes.map((c) => c.path),
    epoch: graph.epoch(),
    dropped: all.length - candidates.length,
  };
}
