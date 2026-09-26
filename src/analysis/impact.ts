import { normalizePath } from "../render/outline.ts";
import type { Graph } from "../db/graph.ts";
import { edgeGlyph, paint, treeLines } from "../render/term.ts";
import { lookupSymbol } from "../index/handles.ts";
import { changedSymbols, symbolsByIds, symbolsOfFiles, workingChanges, type SymLite } from "./diff.ts";
import { documentsCovering } from "./documents.ts";

export const DEFAULT_DEPTH = 3;
/** Minimum co-change support for a partner to be reported (docs/spec.md §6). */
export const COCHANGE_SUPPORT = 0.3;

/** Edge kinds that make a symbol depend on another; `tests` edges are reported separately. */
const DEPENDENCY_KINDS = ["calls", "references", "imports", "extends", "implements"] as const;

export interface Impacted {
  handle: string;
  kind: string;
  qualname: string;
  path: string;
  line: number;
  depth: number;
  /** Kind of the edge that first reached it. */
  via: string;
  /** Best product of edge confidences along a path from the target. */
  confidence: number;
}

export interface CoChange {
  path: string;
  support: number;
  count: number;
}

export interface ImpactResult {
  targets: { handle: string; kind: string; qualname: string; path: string; line: number }[];
  depth: number;
  callers: Impacted[];
  callerCount: number;
  callerFiles: number;
  tests: string[];
  cochange: CoChange[];
  /** Documents that cover the targets' files: the prose a change also invalidates. */
  documents: { path: string; confidence: number }[];
  summary: string;
}

export type TargetLookup = { symbols: SymLite[] } | { error: string };

/** A file path (all its symbols), a handle, `path#qualname` or a unique bare name. */
export function resolveTargets(graph: Graph, refs: string[]): TargetLookup {
  const ids: number[] = [];
  const files: string[] = [];
  for (const ref of refs) {
    // `./src/a.ts`, an absolute path under the root and `src/a.ts` all name the same file.
    const path = normalizePath(graph, ref);
    const isFile = graph.stmt<{ id: number }, [string]>("SELECT id FROM files WHERE path = ?").get(path);
    if (isFile) {
      files.push(path);
      continue;
    }
    const found = lookupSymbol(graph, ref);
    if ("none" in found) return { error: `no symbol or file matches '${ref}'` };
    if ("candidates" in found) {
      return { error: `'${ref}' is ambiguous; use a handle:\n${found.candidates.map((c) => `  ${c.handle} ${c.path}:${c.start_line}`).join("\n")}` };
    }
    ids.push(found.symbol.id);
  }
  const byId = new Map<number, SymLite>();
  for (const s of [...symbolsByIds(graph, ids), ...symbolsOfFiles(graph, files)]) byId.set(s.id, s);
  return { symbols: [...byId.values()] };
}

/** Symbols touched by the working tree's diff against HEAD (`--diff`). */
export async function diffTargets(graph: Graph): Promise<SymLite[]> {
  return changedSymbols(graph, await workingChanges(graph.root));
}

interface InEdge {
  src: number;
  dst: number;
  kind: string;
  confidence: number;
}

/** Inbound dependency edges of a set of symbols: one query per BFS level. */
function inbound(graph: Graph, ids: number[]): InEdge[] {
  return graph
    .stmt<InEdge, [string]>(
      `SELECT src, dst, kind, confidence FROM edges
       WHERE dst IN (SELECT value FROM json_each(?)) AND kind IN ('calls','references','imports','extends','implements')
       ORDER BY dst, src, kind`,
    )
    .all(JSON.stringify(ids));
}

/** Test files (paths, sorted) with a `tests` edge into any of `ids`. */
export function testFilesFor(graph: Graph, ids: number[]): string[] {
  if (ids.length === 0) return [];
  return graph
    .stmt<{ path: string }, [string]>(
      `SELECT DISTINCT f.path FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
       WHERE e.kind = 'tests' AND e.dst IN (SELECT value FROM json_each(?)) ORDER BY f.path`,
    )
    .all(JSON.stringify(ids))
    .map((r) => r.path);
}

/**
 * Transitive dependants of `targets` up to `depth` hops with confidences, the tests that reach the
 * targets or those dependants, and co-change partners of the targets' files.
 */
export function impact(graph: Graph, targets: SymLite[], depth = DEFAULT_DEPTH): ImpactResult {
  const targetIds = new Set(targets.map((t) => t.id));
  const reached = new Map<number, { depth: number; via: string; confidence: number }>();
  let frontier = [...targetIds];
  const conf = new Map<number, number>(frontier.map((id) => [id, 1]));
  for (let d = 1; d <= depth && frontier.length > 0; d++) {
    const next = new Map<number, { via: string; confidence: number }>();
    for (const e of inbound(graph, frontier)) {
      if (targetIds.has(e.src)) continue;
      const c = (conf.get(e.dst) ?? 1) * e.confidence;
      if (reached.has(e.src)) continue;
      const cur = next.get(e.src);
      if (!cur || c > cur.confidence) next.set(e.src, { via: e.kind, confidence: c });
    }
    frontier = [];
    for (const [id, v] of next) {
      reached.set(id, { depth: d, ...v });
      conf.set(id, v.confidence);
      frontier.push(id);
    }
  }
  const syms = symbolsByIds(graph, [...reached.keys()]);
  const callers: Impacted[] = syms
    .map((s) => {
      const r = reached.get(s.id)!;
      return { handle: s.handle, kind: s.kind, qualname: s.qualname, path: s.path, line: s.startLine, depth: r.depth, via: r.via, confidence: Math.round(r.confidence * 100) / 100 };
    })
    .sort((a, b) => a.depth - b.depth || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.line - b.line);

  const tests = testFilesFor(graph, [...targetIds, ...reached.keys()]);
  const targetPaths = [...new Set(targets.map((t) => t.path))].sort();
  const cochange = cochangeOf(graph, targetPaths);
  const docs = new Map<string, number>();
  for (const d of documentsCovering(graph, targetPaths)) docs.set(d.path, Math.max(docs.get(d.path) ?? 0, d.confidence));
  const documents = [...docs].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([path, confidence]) => ({ path, confidence }));
  const callerCount = callers.filter((c) => c.kind !== "module").length;
  const callerFiles = new Set(callers.map((c) => c.path)).size;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const summary = `${plural(callerCount, "caller")} in ${plural(callerFiles, "file")} · ${plural(tests.length, "test")} · ${plural(cochange.length, "co-change partner")}`;
  return {
    targets: targets.map((t) => ({ handle: t.handle, kind: t.kind, qualname: t.qualname, path: t.path, line: t.startLine })),
    depth,
    callers,
    callerCount,
    callerFiles,
    tests,
    cochange,
    documents,
    summary,
  };
}

/** Co-change partners (support >= 0.3) of the given files, best first, excluding the files themselves. */
export function cochangeOf(graph: Graph, paths: string[]): CoChange[] {
  if (paths.length === 0) return [];
  const rows = graph
    .stmt<{ path: string; support: number; count: number }, [string]>(
      `SELECT f.path AS path, max(c.support) AS support, max(c.count) AS count FROM (
         SELECT file_b AS other, file_a AS self, support, count FROM cochange
         UNION ALL SELECT file_a, file_b, support, count FROM cochange
       ) c JOIN files f ON f.id = c.other JOIN files t ON t.id = c.self
       WHERE t.path IN (SELECT value FROM json_each(?)) AND c.support >= ${COCHANGE_SUPPORT}
       GROUP BY f.path ORDER BY support DESC, f.path`,
    )
    .all(JSON.stringify(paths));
  const own = new Set(paths);
  return rows.filter((r) => !own.has(r.path)).map((r) => ({ path: r.path, support: Math.round(r.support * 100) / 100, count: r.count }));
}

const confText = (c: number): string => (c < 1 ? `~${c.toFixed(2)}` : "");

/**
 * `sgx impact` text: summary line, then each depth as a connector tree whose rows carry the edge
 * glyph for how the caller reaches the target (`⋯▶` when the edge was inferred).
 */
export function renderImpact(r: ImpactResult): string {
  const ink = paint();
  const dim = ink.grey;
  const head = r.targets.length === 1 ? `${r.targets[0]!.handle} ${r.targets[0]!.qualname || r.targets[0]!.path} · ${r.targets[0]!.path}:${r.targets[0]!.line}` : `${r.targets.length} targets`;
  const lines = [`${ink.bold("impact")} ${head}`, dim(r.summary)];
  const group = (title: string, rows: (string | { text: string; lead: string })[]) => {
    if (rows.length === 0) return;
    const items = rows.map((r) => (typeof r === "string" ? { depth: 0, text: r } : { depth: 0, ...r }));
    lines.push(title, ...treeLines(items, { indent: "  ", ink: dim }));
  };
  for (let d = 1; d <= r.depth; d++) {
    const at = r.callers.filter((c) => c.depth === d);
    if (at.length === 0) continue;
    group(
      d === 1 ? "direct" : `depth ${d}`,
      at.map((c) => {
        const conf = confText(c.confidence);
        const tail = dim([c.via, conf].filter(Boolean).join(" "));
        const what = c.kind === "module" ? `${ink.cyan(c.handle)} module ${c.path}:${c.line}` : `${ink.cyan(c.handle)} ${c.kind} ${c.qualname}  ${c.path}:${c.line}`;
        return { lead: edgeGlyph(c.via, c.confidence), text: `${what}  ${tail}` };
      }),
    );
  }
  group("tests", r.tests);
  group("co-change", r.cochange.map((c) => `${c.path}  support ${c.support.toFixed(2)} (${c.count} commits)`));
  group("documented by", r.documents.map((d) => `${d.path}${confText(d.confidence) ? `  ${dim(confText(d.confidence))}` : ""}`));
  return lines.join("\n");
}

