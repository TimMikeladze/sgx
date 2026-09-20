/**
 * What sgx can say about a pull request that GitHub cannot: which symbols its files contain, who
 * calls them, which tests reach them, which files change with them, and — with a registry — which
 * other repositories consume them.
 */
import { impact, resolveTargets, type ImpactResult } from "../analysis/impact.ts";
import type { Graph } from "../db/graph.ts";
import { fileOwners } from "../git/query.ts";
import { readPull, type PullSummary } from "./store.ts";
import type { GhPull } from "./types.ts";

export interface PullSymbol {
  handle: string;
  qualname: string;
  kind: string;
  path: string;
  line: number;
  exported: boolean;
}

/** One repository that imports a package this pull request changes. */
export interface CrossRepoConsumer {
  repo: string;
  package: string;
  files: string[];
}

export interface PullReview {
  pull: GhPull;
  /** Changed paths that are in the graph, and those that are not (deleted, or never indexed). */
  indexed: string[];
  unindexed: string[];
  symbols: PullSymbol[];
  impact: ImpactResult | null;
  /** Reviewers the history suggests: the top author of each changed file. */
  suggestedReviewers: { email: string; name: string; files: number; share: number }[];
  consumers: CrossRepoConsumer[];
  summary: string;
}

export interface ReviewOptions {
  depth?: number;
  /** Cross-repo consumers, resolved by the caller from the registry. */
  consumers?: CrossRepoConsumer[];
}

const REVIEWERS = 3;

/** Symbols declared in the pull request's changed files, exported first. */
export function pullSymbols(graph: Graph, paths: string[]): PullSymbol[] {
  if (paths.length === 0) return [];
  const marks = paths.map(() => "?").join(",");
  return graph
    .stmt<{ handle: string; qualname: string; kind: string; path: string; line: number; exported: number }, string[]>(
      `SELECT s.handle, s.qualname, s.kind, f.path, s.start_line AS line, s.exported
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE f.path IN (${marks}) AND s.kind != 'module'
       ORDER BY s.exported DESC, CASE WHEN s.kind IN ('section','key','property','selector','element') THEN 1 ELSE 0 END, f.path, s.start_line`,
    )
    .all(...paths)
    .map((r) => ({ ...r, exported: r.exported === 1 }));
}

/** The top author of each changed file, merged — who has actually worked here. */
export function suggestReviewers(graph: Graph, paths: string[]): PullReview["suggestedReviewers"] {
  const byEmail = new Map<string, { email: string; name: string; files: number; share: number }>();
  for (const path of paths) {
    const top = fileOwners(graph, path)[0];
    if (!top) continue;
    const e = byEmail.get(top.email) ?? { email: top.email, name: top.name, files: 0, share: 0 };
    e.files++;
    e.share += top.share;
    byEmail.set(top.email, e);
  }
  return [...byEmail.values()]
    .map((e) => ({ ...e, share: e.share / e.files }))
    .sort((a, b) => b.files - a.files || b.share - a.share)
    .slice(0, REVIEWERS);
}

/** Resolve a pull request into the graph and compute its blast radius. */
export function reviewPull(graph: Graph, number: number, opts: ReviewOptions = {}): PullReview | null {
  const pull = readPull(graph, number);
  if (!pull) return null;
  const known = new Set(graph.stmt<{ path: string }, []>("SELECT path FROM files").all().map((r) => r.path));
  const indexed = pull.files.map((f) => f.path).filter((p) => known.has(p));
  const unindexed = pull.files.map((f) => f.path).filter((p) => !known.has(p));
  const symbols = pullSymbols(graph, indexed);
  const targets = resolveTargets(graph, indexed);
  const blast = "error" in targets || targets.symbols.length === 0 ? null : impact(graph, targets.symbols, opts.depth ?? 3);
  const consumers = opts.consumers ?? [];
  const summary = [
    `${pull.files.length} file${pull.files.length === 1 ? "" : "s"} · +${pull.additions}/-${pull.deletions}`,
    `${symbols.length} symbol${symbols.length === 1 ? "" : "s"}`,
    blast ? `${blast.callerCount} callers in ${blast.callerFiles} files` : "no indexed symbols",
    blast ? `${blast.tests.length} tests` : "",
    consumers.length > 0 ? `${consumers.length} downstream repo${consumers.length === 1 ? "" : "s"}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return { pull, indexed, unindexed, symbols, impact: blast, suggestedReviewers: suggestReviewers(graph, indexed), consumers, summary };
}

const day = (ts: number) => (ts ? new Date(ts * 1000).toISOString().slice(0, 10) : "—");

export function renderPullList(rows: PullSummary[]): string {
  if (rows.length === 0) return "no pull requests synced — run `sgx github sync`";
  return rows
    .map((p) => `${`#${p.number}`.padStart(5)} ${p.state.padEnd(6)} ${p.draft ? "draft " : "      "}${p.title.slice(0, 60).padEnd(60)} ${p.author.padEnd(14)} ${p.changedFiles}f +${p.additions}/-${p.deletions} ${day(p.updatedTs)}`)
    .join("\n");
}

export function renderReview(r: PullReview): string {
  const p = r.pull;
  const checks = p.checks.map((c) => `${c.name} ${c.conclusion || c.status}`).join(" · ") || "no checks";
  const lines = [
    `#${p.number} ${p.title}`,
    `${p.state}${p.draft ? " (draft)" : ""} · ${p.author} · ${p.head} → ${p.base} · ${p.reviewDecision || "no decision"} · ${day(p.updatedTs)}`,
    `checks     ${checks}`,
    `files      ${r.summary}`,
  ];
  if (r.unindexed.length > 0) lines.push(`not indexed ${r.unindexed.join(", ")}`);
  if (r.symbols.length > 0) {
    lines.push("", "symbols");
    for (const s of r.symbols.slice(0, 15)) lines.push(`  ${s.handle} ${s.kind.padEnd(9)} ${s.qualname || s.path} ${s.path}:${s.line}`);
    if (r.symbols.length > 15) lines.push(`  … ${r.symbols.length - 15} more`);
  }
  if (r.impact) {
    lines.push("", `impact     ${r.impact.summary}`);
    for (const c of r.impact.callers.slice(0, 10)) lines.push(`  ${c.confidence < 1 ? "~" : " "}${c.handle} ${c.qualname} ${c.path}:${c.line} (${c.via}, depth ${c.depth})`);
    if (r.impact.tests.length > 0) lines.push(`tests      ${r.impact.tests.join(" ")}`);
    if (r.impact.cochange.length > 0) lines.push(`co-change  ${r.impact.cochange.map((c) => `${c.path} (${Math.round(c.support * 100)}%)`).join(" · ")}`);
  }
  if (r.consumers.length > 0) {
    lines.push("", "downstream");
    for (const c of r.consumers) lines.push(`  ${c.repo} imports ${c.package} in ${c.files.length} file${c.files.length === 1 ? "" : "s"}: ${c.files.slice(0, 3).join(", ")}`);
  }
  if (r.suggestedReviewers.length > 0) {
    lines.push("", `reviewers  ${r.suggestedReviewers.map((v) => `${v.name || v.email} (${v.files} files, ${Math.round(v.share * 100)}%)`).join(" · ")}`);
  }
  return lines.join("\n");
}
