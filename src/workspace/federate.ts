/**
 * Federated queries: each repository answers from its own graph and the answers merge here. No
 * query ever joins across SQLite files — a repo that is mid-index or missing degrades one row of
 * the answer rather than failing it.
 */
import { impact, resolveTargets, type ImpactResult } from "../analysis/impact.ts";
import { hotspots, type Hotspot } from "../analysis/hotspots.ts";
import { packContext, DEFAULT_BUDGET, type ContextResult } from "../context/pack.ts";
import { indexRepo, type IndexResult } from "../index/indexer.ts";
import { findSymbols, type FindHit } from "../index/search.ts";
import { graphStats, type GraphStats } from "../index/stats.ts";
import { changesSince, type ChangeRow } from "../watch/feed.ts";
import { accumulate, finishGroups, type GroupAgg, type GroupBy, type GroupStat, type UsageFilter } from "../telemetry/usage.ts";
import { conceptNeighbours, type ConceptNeighbour } from "./concepts.ts";
import { consumersOf, listLinks, listProjects, type LinkRow } from "./registry.ts";
import type { OpenRepo, OpenScope } from "./scope.ts";

/** Anything federated carries the repository it came from. */
export type OfRepo<T> = T & { repo: string };

const tag = <T>(repo: OpenRepo, rows: T[]): OfRepo<T>[] => rows.map((r) => ({ ...r, repo: repo.slug }));

export interface FederatedFind {
  query: string;
  repos: number;
  hits: OfRepo<FindHit>[];
}

/** Search every repository and merge by score (lower is better), capped at `limit`. */
export function federatedFind(scope: OpenScope, query: string, opts: { limit?: number; kind?: string; in?: string } = {}): FederatedFind {
  const limit = opts.limit ?? 20;
  const hits: OfRepo<FindHit>[] = [];
  for (const repo of scope.repos) hits.push(...tag(repo, findSymbols(repo.graph, query, { limit, kind: opts.kind, in: opts.in })));
  hits.sort((a, b) => a.score - b.score || (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0) || (a.path < b.path ? -1 : 1));
  return { query, repos: scope.repos.length, hits: hits.slice(0, limit) };
}

export interface FederatedStats {
  workspace: string;
  repos: OfRepo<GraphStats>[];
  totals: { repos: number; files: number; loc: number; symbols: number; edges: number; refs: number };
  languages: { lang: string; files: number; loc: number }[];
}

export function federatedStats(scope: OpenScope): FederatedStats {
  const repos = scope.repos.map((r) => ({ ...graphStats(r.graph), repo: r.slug }));
  const langs = new Map<string, { lang: string; files: number; loc: number }>();
  for (const s of repos) {
    for (const l of s.languages) {
      const e = langs.get(l.lang) ?? { lang: l.lang, files: 0, loc: 0 };
      e.files += l.files;
      e.loc += l.loc;
      langs.set(l.lang, e);
    }
  }
  return {
    workspace: scope.workspace,
    repos,
    totals: {
      repos: repos.length,
      files: repos.reduce((n, s) => n + s.files, 0),
      loc: repos.reduce((n, s) => n + s.loc, 0),
      symbols: repos.reduce((n, s) => n + s.symbols, 0),
      edges: repos.reduce((n, s) => n + s.edges, 0),
      refs: repos.reduce((n, s) => n + s.refs, 0),
    },
    languages: [...langs.values()].sort((a, b) => b.files - a.files || (a.lang < b.lang ? -1 : 1)),
  };
}

export function federatedHotspots(scope: OpenScope, limit = 20): OfRepo<Hotspot>[] {
  const rows: OfRepo<Hotspot>[] = [];
  for (const repo of scope.repos) rows.push(...tag(repo, hotspots(repo.graph, limit)));
  rows.sort((a, b) => b.score - a.score || (a.repo < b.repo ? -1 : 1) || (a.path < b.path ? -1 : 1));
  return rows.slice(0, limit);
}

export function federatedChanges(scope: OpenScope, limit = 200): OfRepo<ChangeRow>[] {
  const rows: OfRepo<ChangeRow>[] = [];
  for (const repo of scope.repos) rows.push(...tag(repo, changesSince(repo.graph, 0, limit)));
  rows.sort((a, b) => b.epoch - a.epoch || (a.repo < b.repo ? -1 : 1));
  return rows.slice(0, limit);
}

/** Refresh every repository in the scope, in parallel — the watcher is per repo, this is not. */
export async function federatedIndex(scope: OpenScope, opts: { force?: boolean } = {}): Promise<OfRepo<IndexResult>[]> {
  return Promise.all(scope.repos.map(async (r) => ({ ...(await indexRepo(r.graph, opts)), repo: r.slug })));
}

export interface FederatedImpact {
  repo: string;
  result: ImpactResult;
  /** Repositories importing a package this repository publishes. */
  consumers: LinkRow[];
}

/**
 * Blast radius for a target in whichever repository declares it, plus the downstream repositories
 * from the registry. The cross-repo half is package-level: sgx knows who imports the package, and
 * says so, rather than pretending to resolve into another repository's symbols.
 */
export function federatedImpact(scope: OpenScope, refs: string[], depth = 3): FederatedImpact[] {
  const out: FederatedImpact[] = [];
  for (const repo of scope.repos) {
    const targets = resolveTargets(repo.graph, refs);
    if ("error" in targets || targets.symbols.length === 0) continue;
    out.push({
      repo: repo.slug,
      result: impact(repo.graph, targets.symbols, depth),
      consumers: repo.id === null ? [] : consumersOf(scope.registry, repo.id),
    });
  }
  return out;
}

export interface FederatedContext {
  workspace: string;
  budget: number;
  tokens: number;
  text: string;
  blocks: { repo: string; tokens: number; result: ContextResult }[];
}

/**
 * Pack context across repositories. The budget is split by how well each repository matches the
 * task: every repo packs a probe at a small budget, and the real budget is shared in proportion to
 * the probes' best seed scores, so an unrelated repository costs a header and nothing more.
 */
export function federatedContext(scope: OpenScope, task: string, budget = DEFAULT_BUDGET): FederatedContext {
  const repos = scope.repos;
  if (repos.length === 1) {
    const result = packContext(repos[0]!.graph, task, { budget });
    return { workspace: scope.workspace, budget, tokens: result.tokens, text: result.text, blocks: [{ repo: repos[0]!.slug, tokens: result.tokens, result }] };
  }
  const PROBE = 400;
  const weights = repos.map((r) => {
    const probe = packContext(r.graph, task, { budget: PROBE });
    return Math.max(0, probe.symbols.reduce((n, s) => n + s.score, 0));
  });
  const total = weights.reduce((n, w) => n + w, 0);
  const blocks: FederatedContext["blocks"] = [];
  let text = "";
  let tokens = 0;
  repos.forEach((repo, i) => {
    const share = total > 0 ? weights[i]! / total : 1 / repos.length;
    const slice = Math.floor(budget * share);
    if (slice < 200) return;
    const result = packContext(repo.graph, task, { budget: slice });
    if (result.symbols.length === 0) return;
    blocks.push({ repo: repo.slug, tokens: result.tokens, result });
    tokens += result.tokens;
    text += `${text ? "\n\n" : ""}── ${repo.slug} ──\n${result.text}`;
  });
  const header = `workspace ${scope.workspace} · ~${tokens.toLocaleString("en-US")}/${budget.toLocaleString("en-US")} tok · ${blocks.length} of ${repos.length} repos\n\n`;
  return { workspace: scope.workspace, budget, tokens, text: blocks.length === 0 ? `workspace ${scope.workspace} · nothing matched '${task}'` : header + text, blocks };
}

export interface WorkspaceRepoSummary {
  repo: string;
  name: string;
  project: string;
  root: string;
  present: boolean;
  registered: boolean;
  epoch: number;
  files: number;
  loc: number;
  symbols: number;
  edges: number;
  head: string | null;
  branch: string | null;
  packages: string[];
}

export interface WorkspaceOverview {
  workspace: string;
  projects: { slug: string; name: string; repos: number }[];
  repos: WorkspaceRepoSummary[];
  links: LinkRow[];
  /** Concepts two or more repositories share — the relatedness no import records. */
  shared: ConceptNeighbour[];
  totals: FederatedStats["totals"];
  languages: FederatedStats["languages"];
}

/** Everything the `/workspace` screen and `sgx workspace show` need, in one pass. */
export function workspaceOverview(scope: OpenScope): WorkspaceOverview {
  const stats = federatedStats(scope);
  const wsRow = scope.registry.db.query<{ id: number }, [string]>("SELECT id FROM workspaces WHERE slug = ?").get(scope.workspace);
  const projects = wsRow
    ? listProjects(scope.registry, wsRow.id).map((p) => ({
        slug: p.slug,
        name: p.name,
        repos: scope.repos.filter((r) => r.project === p.slug).length,
      }))
    : [];
  const repos: WorkspaceRepoSummary[] = scope.repos.map((r, i) => {
    const s = stats.repos[i]!;
    const branch = r.graph.stmt<{ name: string }, []>("SELECT name FROM branches WHERE is_head = 1 LIMIT 1").get()?.name ?? null;
    return {
      repo: r.slug,
      name: r.name,
      project: r.project,
      root: r.root,
      present: r.present,
      registered: r.registered,
      epoch: s.epoch,
      files: s.files,
      loc: s.loc,
      symbols: s.symbols,
      edges: s.edges,
      head: s.git.head,
      branch,
      // A monorepo can declare the same package name in more than one manifest; show it once.
      packages: r.graph.stmt<{ name: string }, []>("SELECT DISTINCT name FROM packages WHERE name IS NOT NULL AND name != '' ORDER BY name").all().map((p) => p.name),
    };
  });
  return {
    workspace: scope.workspace,
    projects,
    repos,
    links: wsRow ? listLinks(scope.registry, { workspaceId: wsRow.id }) : [],
    shared: conceptNeighbours(scope),
    totals: stats.totals,
    languages: stats.languages,
  };
}

/**
 * Usage across a scope (docs/usage-breakdown.md). `repo` and `project` key by where the calls were
 * recorded; `agent`, `tool`, `surface` and `session` sum the same key across every repository.
 * Each repo is read from its own graph — nothing joins across SQLite files.
 */
export function federatedUsage(scope: OpenScope, filter: UsageFilter, by: GroupBy): GroupStat[] {
  const aggs = new Map<string, GroupAgg>();
  for (const repo of scope.repos) {
    if (by === "repo" || by === "project") {
      const key = by === "repo" ? repo.slug : repo.project || "-";
      accumulate(repo.graph, filter, "tool", aggs, () => key);
    } else {
      accumulate(repo.graph, filter, by, aggs);
    }
  }
  return finishGroups(aggs.values());
}
