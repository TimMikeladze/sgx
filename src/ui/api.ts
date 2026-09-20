import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { check, stronglyConnected, type CheckResult, type Finding } from "../analysis/check.ts";
import { documentCovers, documentsCovering } from "../analysis/documents.ts";
import { hotspots, type Hotspot } from "../analysis/hotspots.ts";
import { impact, resolveTargets, type ImpactResult } from "../analysis/impact.ts";
import { packContext, type ContextResult } from "../context/pack.ts";
import type { Graph } from "../db/graph.ts";
import { git } from "../git/git.ts";
import { lookupSymbol } from "../index/handles.ts";
import { findSymbols, type FindHit } from "../index/search.ts";
import { graphStats, type GraphStats } from "../index/stats.ts";
import { listFlavors } from "../flavors/store.ts";
import { conceptsOfSymbol, type ConceptHit } from "../semantic/store.ts";
import type { FlavorReport } from "../flavors/types.ts";
import { childrenOf, loadFileSyms, loadSymsById, renderFileOutline, renderSymbol, Sources, type Level, type Sym } from "../render/symbols.ts";
import { estimateTokens } from "../render/tokens.ts";
import { ledgerSavings } from "../watch/ledger.ts";
import { listNotes, type NoteRecord } from "../watch/notes.ts";

/** Failure with an HTTP status; the server turns it into `{ error }`. */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Resolve a request path inside `root`. Anything that leaves the root (`..`, absolute paths outside it,
 * NUL bytes) is rejected, so no API can read outside the indexed repository. Returns the repo-relative path.
 */
export function safePath(root: string, input: string): string {
  if (input === "" || input.includes("\0")) throw new ApiError(400, "invalid path");
  const abs = resolve(root, input);
  const rel = relative(root, abs);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ApiError(403, "path is outside the repository");
  return rel.split(sep).join("/");
}

export interface Activity {
  /** Files re-indexed per minute, oldest first, `minutes` buckets ending now. */
  buckets: { minute: number; files: number; batch: boolean }[];
  minutes: number;
  peak: number;
}

export interface Fidelity {
  sampled: number;
  symbols: number;
  levels: { level: Level; renders: string; tokens: number }[];
  /** How much smaller the mean L1 is than the mean L3, as a percentage (estimate). */
  l1SavingPct: number;
}

/** Graph size at one committed epoch (a row of `history`). */
export interface TrendPoint {
  epoch: number;
  ts: number;
  files: number;
  symbols: number;
  edges: number;
}

export interface Trend {
  /** The newest points, oldest first; empty below two recorded epochs (nothing to draw). */
  points: TrendPoint[];
  /** Change over the last 24 hours (or since the first recorded epoch when younger); null below two points. */
  today: { files: number; symbols: number; edges: number } | null;
}

export interface Overview {
  version: string;
  repo: { name: string; root: string; head: string | null; branch: string | null };
  stats: GraphStats;
  flavors: FlavorReport;
  framework: { routes: number; pages: number; layouts: number; middleware: number; proxies: number; operations: number };
  /** Test files with a `tests` edge, of all test files. */
  testsLinked: { linked: number; total: number };
  /** Findings of `check --all` (cycles, dead exports, rule violations). */
  findings: { counts: CheckResult["counts"]; deadExports: number; cycles: number; top: Finding[] };
  ledger: { refs: number; bytes: number; tokens: number };
  activity: Activity;
  trend: Trend;
  fidelity: Fidelity;
  hotspots: Hotspot[];
  dbBytes: number;
}

const ACTIVITY_MINUTES = 48;
const BATCH_FILES = 20;
const FIDELITY_SAMPLE = 240;

const LEVEL_RENDERS: Record<Level, string> = {
  0: "handle, kind, name, location",
  1: "signature",
  2: "signature, doc, member outline",
  3: "full source",
};

/** Files touched per minute over the last 48 minutes, from the change feed's timestamps. */
export function activity(graph: Graph, now = Date.now()): Activity {
  const start = Math.floor(now / 60000) - (ACTIVITY_MINUTES - 1);
  const rows = graph
    .stmt<{ minute: number; files: number }, [number]>("SELECT ts / 60000 AS minute, count(DISTINCT path) AS files FROM changes WHERE ts >= ? GROUP BY ts / 60000")
    .all(start * 60000);
  const byMinute = new Map(rows.map((r) => [r.minute, r.files]));
  const buckets = Array.from({ length: ACTIVITY_MINUTES }, (_, i) => {
    const files = byMinute.get(start + i) ?? 0;
    return { minute: start + i, files, batch: files >= BATCH_FILES };
  });
  return { buckets, minutes: ACTIVITY_MINUTES, peak: Math.max(0, ...buckets.map((b) => b.files)) };
}

const TREND_POINTS = 32;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Sparkline points and the "+N today" deltas from `history` (one row per committed epoch). */
export function trend(graph: Graph, now = Date.now()): Trend {
  const total = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM history").get()!.n;
  if (total < 2) return { points: [], today: null };
  const points = graph
    .stmt<TrendPoint, [number]>("SELECT epoch, ts, files, symbols, edges FROM (SELECT * FROM history ORDER BY epoch DESC LIMIT ?) ORDER BY epoch")
    .all(TREND_POINTS);
  const latest = points[points.length - 1]!;
  const base =
    graph.stmt<TrendPoint, [number]>("SELECT epoch, ts, files, symbols, edges FROM history WHERE ts <= ? ORDER BY epoch DESC LIMIT 1").get(now - DAY_MS) ??
    graph.stmt<TrendPoint, []>("SELECT epoch, ts, files, symbols, edges FROM history ORDER BY epoch LIMIT 1").get()!;
  return { points, today: { files: latest.files - base.files, symbols: latest.symbols - base.symbols, edges: latest.edges - base.edges } };
}

/** Mean estimated tokens per fidelity level over a deterministic sample of symbols (every k-th by id). */
export function fidelity(graph: Graph): Fidelity {
  const ids = graph.stmt<{ id: number }, []>("SELECT id FROM symbols WHERE kind != 'module' ORDER BY id").all().map((r) => r.id);
  const step = Math.max(1, Math.floor(ids.length / FIDELITY_SAMPLE));
  const picked = ids.filter((_, i) => i % step === 0).slice(0, FIDELITY_SAMPLE);
  const syms = loadSymsById(graph, picked);
  const sources = new Sources(graph.root);
  const files = new Map<number, Map<number, Sym[]>>();
  const totals = [0, 0, 0, 0];
  for (const s of syms) {
    let kids = files.get(s.fileId);
    if (!kids) files.set(s.fileId, (kids = childrenOf(loadFileSyms(graph, s.fileId))));
    for (const level of [0, 1, 2, 3] as const) totals[level]! += estimateTokens(renderSymbol(s, level, sources, kids, { location: "path" }));
  }
  const n = Math.max(1, syms.length);
  const levels = ([0, 1, 2, 3] as const).map((level) => ({ level, renders: LEVEL_RENDERS[level], tokens: Math.round(totals[level]! / n) }));
  const l3 = levels[3]!.tokens;
  return { sampled: syms.length, symbols: ids.length, levels, l1SavingPct: l3 > 0 ? Math.round((1 - levels[1]!.tokens / l3) * 100) : 0 };
}

/** Per-epoch cache for the analyses that walk the whole graph. */
function perEpoch<T>(compute: (graph: Graph) => T): (graph: Graph) => T {
  const cache = new WeakMap<Graph, { epoch: number; value: T }>();
  return (graph) => {
    const epoch = graph.epoch();
    const hit = cache.get(graph);
    if (hit && hit.epoch === epoch) return hit.value;
    const value = compute(graph);
    cache.set(graph, { epoch, value });
    return value;
  };
}

const cachedFindings = perEpoch((graph) => check(graph, { mode: "all" }));
const cachedFidelity = perEpoch(fidelity);

function testsLinked(graph: Graph): { linked: number; total: number } {
  const total = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files WHERE is_test = 1").get()!.n;
  const linked = graph
    .stmt<{ n: number }, []>(
      `SELECT count(DISTINCT s.file_id) AS n FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
       WHERE e.kind = 'tests' AND f.is_test = 1`,
    )
    .get()!.n;
  return { linked, total };
}

/** The checked-out branch, or null on a detached HEAD or outside git. */
async function currentBranch(root: string): Promise<string | null> {
  const r = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null);
  const name = r && r.code === 0 ? r.stdout.trim() : "";
  return name && name !== "HEAD" ? name : null;
}

export async function overview(graph: Graph): Promise<Overview> {
  const stats = graphStats(graph);
  const found = await cachedFindings(graph);
  const counts = new Map(
    graph
      .stmt<{ kind: string; count: number }, []>("SELECT kind, count(*) AS count FROM symbols WHERE kind IN ('route', 'page', 'layout', 'middleware', 'proxy', 'operation') GROUP BY kind")
      .all()
      .map((row) => [row.kind, row.count]),
  );
  return {
    version: pkg.version,
    repo: { name: basename(graph.root), root: graph.root, head: stats.git.head, branch: await currentBranch(graph.root) },
    stats,
    flavors: listFlavors(graph),
    framework: {
      routes: counts.get("route") ?? 0,
      pages: counts.get("page") ?? 0,
      layouts: counts.get("layout") ?? 0,
      middleware: counts.get("middleware") ?? 0,
      proxies: counts.get("proxy") ?? 0,
      operations: counts.get("operation") ?? 0,
    },
    testsLinked: testsLinked(graph),
    findings: {
      counts: found.counts,
      deadExports: found.findings.filter((f) => f.rule === "dead-export").length,
      cycles: found.findings.filter((f) => f.rule === "cycle").length,
      top: found.findings.filter((f) => f.rule !== "dead-export").slice(0, 6),
    },
    ledger: ledgerSavings(graph),
    activity: activity(graph),
    trend: trend(graph),
    fidelity: cachedFidelity(graph),
    hotspots: hotspots(graph, 5),
    dbBytes: existsSync(graph.dbPath) ? statSync(graph.dbPath).size : 0,
  };
}

/** One file's symbol changes in one epoch: a row of the live feed. */
export interface FeedEvent {
  epoch: number;
  /** Commit time (ms since the epoch); the only volatile field. */
  ts: number;
  path: string;
  added: number;
  changed: number;
  removed: number;
  signature: number;
  symbols: { handle: string; qualname: string; kind: string }[];
  /** Set on the row that records the initial full index (no path, no symbols). */
  indexed?: { files: number; symbols: number };
}

export interface FeedResult {
  epoch: number;
  events: FeedEvent[];
}

/** The newest change rows grouped by epoch and file, newest first. */
export function feed(graph: Graph, limit = 400): FeedResult {
  const rows = graph
    .stmt<{ epoch: number; ts: number; handle: string; path: string; kind: string; qualname: string | null }, [number]>(
      `SELECT c.epoch, c.ts, c.handle, c.path, c.kind, s.qualname FROM changes c LEFT JOIN symbols s ON s.handle = c.handle
       ORDER BY c.epoch DESC, c.path, c.id LIMIT ?`,
    )
    .all(limit);
  const groups = new Map<string, FeedEvent>();
  for (const r of rows) {
    const key = `${r.epoch}\0${r.path}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { epoch: r.epoch, ts: r.ts, path: r.path, added: 0, changed: 0, removed: 0, signature: 0, symbols: [] }));
    if (r.kind === "added") g.added++;
    else if (r.kind === "removed") g.removed++;
    else g.changed++;
    if (r.kind === "signature") g.signature++;
    if (g.symbols.length < 4) g.symbols.push({ handle: r.handle, qualname: r.qualname ?? "", kind: r.kind });
  }
  const events = [...groups.values()];
  // The initial full index records no changes; its size is a feed row of its own.
  const cold = graph.stmt<{ epoch: number; ts: number; files: number; symbols: number }, []>("SELECT epoch, ts, files, symbols FROM history WHERE cold = 1 ORDER BY epoch DESC LIMIT 1").get();
  if (cold) {
    const at = events.findIndex((e) => e.epoch < cold.epoch);
    events.splice(at < 0 ? events.length : at, 0, { epoch: cold.epoch, ts: cold.ts, path: "", added: 0, changed: 0, removed: 0, signature: 0, symbols: [], indexed: { files: cold.files, symbols: cold.symbols } });
  }
  return { epoch: graph.epoch(), events };
}

export function search(graph: Graph, q: string, limit = 50, kind?: string): { query: string; hits: FindHit[] } {
  const query = q.trim();
  return { query, hits: query === "" ? [] : findSymbols(graph, query, { limit, kind }) };
}

export const GRAPH_EDGE_KINDS = ["calls", "references", "imports", "extends", "implements", "tests"] as const;
export type GraphEdgeKind = (typeof GRAPH_EDGE_KINDS)[number];

export interface GraphNode {
  handle: string;
  name: string;
  qualname: string;
  kind: string;
  path: string;
  line: number;
  degree: number;
}

export interface GraphLink {
  source: string;
  target: string;
  kind: GraphEdgeKind;
  confidence: number;
}

export interface GraphView {
  epoch: number;
  /** Canonical handle when the view was seeded, otherwise null. */
  seed: string | null;
  depth: number;
  limit: number;
  kinds: GraphEdgeKind[];
  truncated: boolean;
  nodes: GraphNode[];
  links: GraphLink[];
}

interface GraphEdgeRow {
  src: number;
  dst: number;
  kind: GraphEdgeKind;
  confidence: number;
}

/** A deterministic, bounded symbol neighborhood for the WebGL graph screen. */
export function graphView(graph: Graph, opts: { seed?: string; depth?: number; limit?: number; kinds?: readonly string[] } = {}): GraphView {
  const depth = Math.min(3, Math.max(1, Math.floor(opts.depth ?? 2)));
  const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 180)));
  const requested = opts.kinds ?? GRAPH_EDGE_KINDS;
  const bad = requested.find((kind) => !(GRAPH_EDGE_KINDS as readonly string[]).includes(kind));
  if (bad) throw new ApiError(400, `unknown graph edge kind '${bad}'`);
  const kinds = [...new Set(requested)] as GraphEdgeKind[];
  if (kinds.length === 0) throw new ApiError(400, "choose at least one graph edge kind");
  kinds.sort((a, b) => GRAPH_EDGE_KINDS.indexOf(a) - GRAPH_EDGE_KINDS.indexOf(b));
  const kindsJson = JSON.stringify(kinds);

  let canonicalSeed: string | null = null;
  let frontier: number[];
  if (opts.seed?.trim()) {
    const ref = opts.seed.trim();
    const found = lookupSymbol(graph, ref);
    if ("none" in found) throw new ApiError(404, `no symbol matches '${ref}'`);
    if ("candidates" in found) throw new ApiError(409, `'${ref}' is ambiguous: ${found.candidates.map((c) => c.handle).join(", ")}`);
    canonicalSeed = found.symbol.handle;
    frontier = [found.symbol.id];
  } else {
    frontier = graph
      .stmt<{ id: number }, [string, number]>(
        `SELECT s.id FROM symbols s JOIN edges e ON e.src = s.id OR e.dst = s.id
         WHERE s.kind != 'module' AND e.kind IN (SELECT value FROM json_each(?))
         GROUP BY s.id ORDER BY count(*) DESC, s.handle LIMIT ?`,
      )
      .all(kindsJson, Math.min(limit, 12))
      .map((row) => row.id);
  }

  const selected = new Set(frontier);
  let truncated = false;
  const incident = graph.stmt<GraphEdgeRow, [string, string]>(
    `SELECT src, dst, kind, max(confidence) AS confidence FROM edges
     WHERE kind IN (SELECT value FROM json_each(?1))
       AND (src IN (SELECT value FROM json_each(?2)) OR dst IN (SELECT value FROM json_each(?2)))
       AND src != dst
     GROUP BY src, dst, kind ORDER BY confidence DESC, kind, src, dst`,
  );
  for (let level = 0; level < depth && frontier.length > 0; level++) {
    const next: number[] = [];
    for (const edge of incident.all(kindsJson, JSON.stringify(frontier))) {
      for (const id of [edge.src, edge.dst]) {
        if (selected.has(id)) continue;
        if (selected.size >= limit) {
          truncated = true;
          continue;
        }
        selected.add(id);
        next.push(id);
      }
    }
    frontier = next;
  }

  const ids = [...selected];
  if (ids.length === 0) return { epoch: graph.epoch(), seed: canonicalSeed, depth, limit, kinds, truncated, nodes: [], links: [] };
  const idsJson = JSON.stringify(ids);
  const rows = graph
    .stmt<GraphNode & { id: number }, [string, string]>(
      `SELECT s.id, s.handle, s.name, s.qualname, s.kind, f.path, s.start_line AS line,
        (SELECT count(*) FROM edges d WHERE d.kind IN (SELECT value FROM json_each(?1)) AND (d.src = s.id OR d.dst = s.id)) AS degree
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.id IN (SELECT value FROM json_each(?2))
       ORDER BY degree DESC, f.path, s.start_line, s.handle`,
    )
    .all(kindsJson, idsJson);
  const byId = new Map(rows.map((row) => [row.id, row.handle]));
  if (canonicalSeed) {
    const i = rows.findIndex((row) => row.handle === canonicalSeed);
    if (i > 0) rows.unshift(rows.splice(i, 1)[0]!);
  }

  const linkLimit = Math.min(4000, Math.max(1, limit * 6));
  const edgeRows = graph
    .stmt<GraphEdgeRow, [string, string, number]>(
      `SELECT src, dst, kind, max(confidence) AS confidence FROM edges
       WHERE kind IN (SELECT value FROM json_each(?1))
         AND src IN (SELECT value FROM json_each(?2)) AND dst IN (SELECT value FROM json_each(?2)) AND src != dst
       GROUP BY src, dst, kind ORDER BY kind, src, dst, confidence DESC LIMIT ?3`,
    )
    .all(kindsJson, idsJson, linkLimit + 1);
  if (edgeRows.length > linkLimit) truncated = true;
  const links = edgeRows.slice(0, linkLimit).map((edge) => ({
    source: byId.get(edge.src)!,
    target: byId.get(edge.dst)!,
    kind: edge.kind,
    confidence: edge.confidence,
  }));
  const nodes = rows.map(({ id: _id, ...row }) => row);
  return { epoch: graph.epoch(), seed: canonicalSeed, depth, limit, kinds, truncated, nodes, links };
}

export interface Neighbor {
  handle: string;
  kind: string;
  qualname: string;
  path: string;
  line: number;
  edge: string;
  confidence: number;
}

export interface SymbolDetail {
  handle: string;
  kind: string;
  name: string;
  qualname: string;
  signature: string;
  doc: string;
  path: string;
  startLine: number;
  endLine: number;
  exported: boolean;
  /** The four rendered levels with estimated tokens. */
  ladder: { level: Level; text: string; tokens: number }[];
  notes: NoteRecord[];
  callers: Neighbor[];
  callees: Neighbor[];
  impact: ImpactResult | null;
  /** What the semantic layer judged about this symbol; empty until `sgx enrich` has run. */
  concepts: ConceptHit[];
  /** Documents covering this symbol's file, strongest claim first. */
  documents: { path: string; title: string; confidence: number }[];
}

const NEIGHBOR_LIMIT = 50;

function neighbors(graph: Graph, id: number, dir: "callers" | "callees"): Neighbor[] {
  const [near, far] = dir === "callers" ? ["dst", "src"] : ["src", "dst"];
  return graph
    .stmt<Neighbor, [number, number]>(
      `SELECT s.handle, s.kind, s.qualname, f.path, s.start_line AS line, e.kind AS edge, max(e.confidence) AS confidence
       FROM edges e JOIN symbols s ON s.id = e.${far} JOIN files f ON f.id = s.file_id
       WHERE e.${near} = ? AND e.kind NOT IN ('tests', 'documents') AND s.id != ?1
       GROUP BY s.id, e.kind ORDER BY confidence DESC, f.path, s.start_line LIMIT ?2`,
    )
    .all(id, NEIGHBOR_LIMIT);
}

export function symbolDetail(graph: Graph, ref: string): SymbolDetail {
  const found = lookupSymbol(graph, ref);
  if ("none" in found) throw new ApiError(404, `no symbol matches '${ref}'`);
  if ("candidates" in found) throw new ApiError(409, `'${ref}' is ambiguous: ${found.candidates.map((c) => c.handle).join(", ")}`);
  const row = found.symbol;
  const [sym] = loadSymsById(graph, [row.id]);
  if (!sym) throw new ApiError(404, `no symbol matches '${ref}'`);
  const sources = new Sources(graph.root);
  const kids = childrenOf(loadFileSyms(graph, sym.fileId));
  const ladder = ([0, 1, 2, 3] as const).map((level) => {
    const text = renderSymbol(sym, level, sources, kids, { location: "path" });
    return { level, text, tokens: estimateTokens(text) };
  });
  const targets = resolveTargets(graph, [sym.handle]);
  return {
    handle: sym.handle,
    kind: sym.kind,
    name: sym.name,
    qualname: sym.qualname,
    signature: sym.signature,
    doc: sym.doc,
    path: sym.path,
    startLine: sym.startLine,
    endLine: sym.endLine,
    exported: sym.exported,
    ladder,
    notes: listNotes(graph, sym.handle),
    callers: neighbors(graph, row.id, "callers"),
    callees: neighbors(graph, row.id, "callees"),
    impact: "symbols" in targets ? impact(graph, targets.symbols) : null,
    concepts: conceptsOfSymbol(graph, sym.handle),
    documents: docsOf(graph, sym.path),
  };
}

export interface FileDetail {
  path: string;
  lang: string;
  loc: number;
  source: string;
  symbols: {
    handle: string;
    kind: string;
    qualname: string;
    signature: string;
    startLine: number;
    endLine: number;
    depth: number;
    exported: boolean;
    /** Distinct symbols with an edge into this one. */
    callers: number;
    /** Estimated tokens of the symbol's full source (L3). */
    tokens: number;
  }[];
  outlineTokens: number;
  fullTokens: number;
  /** The file's L0 (path), L1 (exports), L2 (outline) and L3 (source) with estimated tokens. */
  ladder: { level: Level; text: string; tokens: number }[];
  /** Files this one imports, and files that import it, with the number of import edges. */
  imports: { path: string; count: number }[];
  importedBy: { path: string; count: number }[];
  /** Test files with a `tests` edge into this file. */
  tests: string[];
  /** Documents covering this file. */
  documents: { path: string; title: string; confidence: number }[];
  /** When this file is itself a document, the paths it covers. */
  covers: { path: string; confidence: number }[];
  notes: NoteRecord[];
}

/** One row per document, keeping its strongest claim over the file. */
function docsOf(graph: Graph, path: string): { path: string; title: string; confidence: number }[] {
  const best = new Map<string, { path: string; title: string; confidence: number }>();
  for (const d of documentsCovering(graph, [path])) {
    const have = best.get(d.path);
    if (!have || d.confidence > have.confidence) best.set(d.path, { path: d.path, title: d.title, confidence: d.confidence });
  }
  return [...best.values()].sort((a, b) => b.confidence - a.confidence || (a.path < b.path ? -1 : 1));
}

const FILE_LINK_LIMIT = 30;

export function fileDetail(graph: Graph, path: string): FileDetail {
  const rel = safePath(graph.root, path);
  const file = graph.stmt<{ id: number; lang: string; loc: number; size: number }, [string]>("SELECT id, lang, loc, size FROM files WHERE path = ?").get(rel);
  if (!file) throw new ApiError(404, `'${rel}' is not in the index`);
  let source: string;
  try {
    source = readFileSync(join(graph.root, rel), "utf8");
  } catch {
    throw new ApiError(404, `'${rel}' is not readable`);
  }
  const all = loadFileSyms(graph, file.id);
  const syms = all.filter((s) => s.kind !== "module");
  const byId = new Map(syms.map((s) => [s.id, s]));
  const depthOf = (s: Sym): number => {
    let d = 0;
    for (let p = s.parentId === null ? undefined : byId.get(s.parentId); p; p = p.parentId === null ? undefined : byId.get(p.parentId)) d++;
    return d;
  };
  const sources = new Sources(graph.root);
  const kids = childrenOf(all);
  const callers = new Map(
    graph
      .stmt<{ dst: number; n: number }, [number]>(
        `SELECT e.dst, count(DISTINCT e.src) AS n FROM edges e JOIN symbols d ON d.id = e.dst
         WHERE d.file_id = ? AND e.kind != 'tests' AND e.kind != 'imports' GROUP BY e.dst`,
      )
      .all(file.id)
      .map((r) => [r.dst, r.n]),
  );
  const outline = renderFileOutline(graph, { id: file.id, path: rel, loc: file.loc, size: file.size }, sources);
  const ladderTexts = [
    rel,
    syms.filter((s) => s.exported && s.parentId === null).map((s) => renderSymbol(s, 1, sources, kids, { location: "path" })).join("\n") || rel,
    outline.text,
    source,
  ];
  const links = (dir: "out" | "in") => {
    const [near, far] = dir === "out" ? ["src", "dst"] : ["dst", "src"];
    return graph
      .stmt<{ path: string; count: number }, [number, number]>(
        `SELECT ff.path AS path, count(*) AS count FROM edges e
         JOIN symbols n ON n.id = e.${near} JOIN symbols f ON f.id = e.${far} JOIN files ff ON ff.id = f.file_id
         WHERE n.file_id = ? AND e.kind = 'imports' AND f.file_id != n.file_id GROUP BY ff.id ORDER BY count DESC, ff.path LIMIT ?`,
      )
      .all(file.id, FILE_LINK_LIMIT);
  };
  const tests = graph
    .stmt<{ path: string }, [number]>(
      `SELECT DISTINCT tf.path AS path FROM edges e JOIN symbols d ON d.id = e.dst JOIN symbols s ON s.id = e.src JOIN files tf ON tf.id = s.file_id
       WHERE e.kind = 'tests' AND d.file_id = ? AND tf.id != d.file_id ORDER BY tf.path`,
    )
    .all(file.id)
    .map((r) => r.path);
  return {
    path: rel,
    lang: file.lang,
    loc: file.loc,
    source,
    symbols: syms.map((s) => ({
      handle: s.handle,
      kind: s.kind,
      qualname: s.qualname,
      signature: s.signature,
      startLine: s.startLine,
      endLine: s.endLine,
      depth: depthOf(s),
      exported: s.exported,
      callers: callers.get(s.id) ?? 0,
      tokens: estimateTokens(renderSymbol(s, 3, sources, kids, { location: "path" })),
    })),
    outlineTokens: outline.outlineTokens,
    fullTokens: outline.fullTokens,
    ladder: ladderTexts.map((text, i) => ({ level: i as Level, text, tokens: estimateTokens(text) })),
    imports: links("out"),
    importedBy: links("in"),
    tests,
    documents: docsOf(graph, rel),
    covers: documentCovers(graph, rel).map((c) => ({ path: c.covered, confidence: c.confidence })),
    notes: listNotes(graph).filter((n) => n.path === rel),
  };
}

export interface ModuleMatrix {
  modules: { name: string; files: number }[];
  /** Import count from module `from` (row) to module `to` (column). */
  cells: { from: string; to: string; count: number; cycle: boolean; edges: { from: string; to: string; count: number }[] }[];
  cycles: string[][];
}

const MODULE_DEPTH = 2;

/** Directory a file belongs to, at most `MODULE_DEPTH` segments deep; root files are `.`. */
export function moduleOf(path: string): string {
  const dir = dirname(path);
  return dir === "." ? "." : dir.split("/").slice(0, MODULE_DEPTH).join("/");
}

export interface FileImportRow {
  from: string;
  to: string;
  count: number;
}

/** Import counts between distinct files; shared by the module matrix and the architecture lens. */
export function fileImportRows(graph: Graph): FileImportRow[] {
  return graph
    .stmt<FileImportRow, []>(
      `SELECT sf.path AS "from", df.path AS "to", count(*) AS count FROM edges e
       JOIN symbols s ON s.id = e.src JOIN files sf ON sf.id = s.file_id
       JOIN symbols d ON d.id = e.dst JOIN files df ON df.id = d.file_id
       WHERE e.kind = 'imports' AND sf.id != df.id GROUP BY sf.id, df.id ORDER BY sf.path, df.path`,
    )
    .all();
}

/** Dependency structure matrix of directories: rows depend on columns, cell = imports between their files. */
export function modules(graph: Graph): ModuleMatrix {
  const counts = new Map<string, number>();
  for (const f of graph.stmt<{ path: string }, []>("SELECT path FROM files WHERE lang != '' ORDER BY path").all()) {
    const m = moduleOf(f.path);
    counts.set(m, (counts.get(m) ?? 0) + 1);
  }
  const names = [...counts.keys()].sort();
  const index = new Map(names.map((n, i) => [n, i]));
  const edges = fileImportRows(graph);
  const cellMap = new Map<string, number>();
  const cellEdges = new Map<string, { from: string; to: string; count: number }[]>();
  for (const e of edges) {
    const from = moduleOf(e.from);
    const to = moduleOf(e.to);
    const key = `${from}\0${to}`;
    cellMap.set(key, (cellMap.get(key) ?? 0) + e.count);
    const list = cellEdges.get(key) ?? [];
    list.push({ from: e.from, to: e.to, count: e.count });
    cellEdges.set(key, list);
  }
  const pairs = [...cellMap].map(([key, count]) => {
    const [from, to] = key.split("\0") as [string, string];
    return { from, to, count, edges: cellEdges.get(key)! };
  });
  const adj: number[][] = names.map(() => []);
  for (const p of pairs) adj[index.get(p.from)!]!.push(index.get(p.to)!);
  const cycles = stronglyConnected(names.length, adj)
    .filter((c) => c.length > 1)
    .map((c) => c.map((i) => names[i]!).sort())
    .sort((x, y) => (x[0]! < y[0]! ? -1 : 1));
  const cycleOf = new Map<string, number>();
  cycles.forEach((c, i) => c.forEach((m) => cycleOf.set(m, i)));
  const cells = pairs.map((p) => ({ ...p, cycle: p.from !== p.to && cycleOf.has(p.from) && cycleOf.get(p.from) === cycleOf.get(p.to) }));
  cells.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  return { modules: names.map((name) => ({ name, files: counts.get(name)! })), cells, cycles };
}

export function context(graph: Graph, task: string, budget: number): ContextResult {
  if (task.trim() === "") throw new ApiError(400, "task is empty");
  return packContext(graph, task, { budget, fresh: true });
}
