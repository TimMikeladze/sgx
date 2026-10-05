/** Every request the UI makes goes through here; response types come from the server's API module. */
import type { CheckResult } from "../../../analysis/check.ts";
import type { Hotspot } from "../../../analysis/hotspots.ts";
import type { ImpactResult } from "../../../analysis/impact.ts";
import type { ContextResult } from "../../../context/pack.ts";
import type { FindHit } from "../../../index/search.ts";
import type { GraphStats } from "../../../index/stats.ts";
import type { ChangeRow } from "../../../watch/feed.ts";
import type { NoteRecord } from "../../../watch/notes.ts";
import type { FeedResult, FileDetail, GraphEdgeKind, GraphNode, GraphView, ModuleMatrix, Overview, SymbolDetail } from "../../api.ts";
import type { FlowEdge, FlowLens, FlowNode, FlowView } from "../../flow.ts";
import type { AuthorRow, CommitDetail, CommitRow, GitOverview, OwnerRow } from "../../../git/query.ts";
import type { PullReview } from "../../../github/review.ts";
import type { PullSummary, StoredRepo } from "../../../github/store.ts";
import type { GhIssue } from "../../../github/types.ts";
import type { SessionStat, TraceRow, UsageSummary } from "../../../telemetry/usage.ts";
import type { WhereResult } from "../../../semantic/query.ts";
import type { CostEstimate, EnrichResult } from "../../../semantic/enrich.ts";
import type { ConceptHit, ConceptRow, EnrichCoverage } from "../../../semantic/store.ts";
import type { FederatedWhere, WorkspaceConcept } from "../../../workspace/concepts.ts";
import type { WorkspaceOverview } from "../../../workspace/federate.ts";
import type { MapState, NodeDetailResponse } from "../../map-api.ts";
import type { PageRequest } from "../../../map/agent.ts";
import type { ExportedMap } from "../../../map/export.ts";
import type { MapNode } from "../../../map/map.ts";
import type { MapArgs } from "../../../map/ops.ts";
import { currentRepo } from "./repo";


export type { ConceptHit, ConceptRow, CostEstimate, EnrichCoverage, EnrichResult, FederatedWhere, WhereResult, WorkspaceConcept };
export type { AuthorRow, CheckResult, CommitDetail, CommitRow, ContextResult, FeedResult, FileDetail, FindHit, FlowEdge, FlowLens, FlowNode, FlowView, GhIssue, GitOverview, GraphEdgeKind, GraphNode, GraphStats, GraphView, Hotspot, ImpactResult, ModuleMatrix, NoteRecord, Overview, OwnerRow, PullReview, PullSummary, StoredRepo, SymbolDetail, WorkspaceOverview };
export type { FeedEvent } from "../../api.ts";
export type { SessionStat, TraceRow, UsageSummary };
export type { MapState, NodeDetailResponse };

/** Which map the map screen addresses: the repository's, or the workspace's when several repositories are served. */
export type MapScope = "repo" | "workspace";
export interface MapSnapshot {
  id: number;
  at: number;
  prompt: string;
  nodes: number;
  map: ExportedMap;
}
export interface MapReply {
  ok: boolean;
  text: string;
  node?: MapNode;
}
/** A browser edit; the server keeps only these fields (src/ui/map-api.ts). */
export type MapActionBody = Partial<Omit<MapArgs, "action">> & { action: MapArgs["action"] };
export type { ArgUse, Bucket, ErrorUse, ToolStat, Transition } from "../../../telemetry/usage.ts";

/** One repository the server is serving. */
export interface RepoInfo {
  slug: string;
  name: string;
  project: string;
  root: string;
  registered: boolean;
  epoch: number;
}

export interface ReposResult {
  workspace: string;
  active: string | null;
  repos: RepoInfo[];
}

export interface GithubResult {
  repo: StoredRepo | null;
  pulls: PullSummary[];
  issues: GhIssue[];
  /** Why the server did or did not refresh from the provider before answering. */
  refresh: { skipped: "" | "offline" | "fresh" | "no-remote"; error: string | null };
}

export class ApiRequestError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, params?: Record<string, string | number | undefined>, init?: RequestInit): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== "") qs.set(k, String(v));
  const repo = currentRepo();
  if (repo) qs.set("repo", repo);
  const res = await fetch(`/api/${path}${qs.size ? `?${qs}` : ""}`, init);
  const body = (await res.json().catch(() => ({}))) as { error?: string; text?: string };
  if (!res.ok) throw new ApiRequestError(res.status, body.error ?? body.text ?? res.statusText);
  return body as T;
}

const mapScope = (scope: MapScope) => ({ scope: scope === "workspace" ? "workspace" : undefined });
const post = <T>(path: string, body: unknown, scope: MapScope) =>
  request<T>(path, mapScope(scope), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export const api = {
  repos: () => request<ReposResult>("repos"),
  workspace: () => request<WorkspaceOverview>("workspace"),
  git: () => request<GitOverview>("git"),
  gitCommits: (limit = 60, path?: string) => request<{ commits: CommitRow[] }>("git/commits", { limit, path }),
  gitAuthors: (limit = 30) => request<{ authors: AuthorRow[] }>("git/authors", { limit }),
  gitCommit: (sha: string) => request<CommitDetail>(`git/commit/${encodeURIComponent(sha)}`),
  gitOwners: (path: string) => request<{ path: string; owners: OwnerRow[] }>("git/owners", { path }),
  github: (limit = 60) => request<GithubResult>("github", { limit }),
  githubSync: () => request<{ slug: string; provider: string; pulls: number; open: number; issues: number }>("github/sync", undefined, { method: "POST" }),
  pull: (number: number) => request<PullReview>(`github/pr/${number}`),
  pullsTouching: (path: string) => request<{ path: string; pulls: PullSummary[] }>("github/touching", { path }),
  concepts: () => request<{ concepts: ConceptRow[]; coverage: EnrichCoverage; estimate: CostEstimate }>("concepts"),
  enrich: () => request<EnrichResult>("enrich", undefined, { method: "POST" }),
  concept: (name: string, limit = 100) => request<{ concept: string; symbols: ConceptHit[] }>("concept", { name, limit }),
  where: (q: string, limit = 30) => request<WhereResult & { text: string }>("where", { q, limit }),
  workspaceWhere: (q: string, limit = 30) => request<FederatedWhere>("workspace/where", { q, limit }),
  workspaceConcepts: () => request<{ workspace: string; concepts: WorkspaceConcept[] }>("workspace/concepts"),
  stats: () => request<GraphStats>("stats"),
  overview: () => request<Overview>("overview"),
  feed: (limit = 400) => request<FeedResult>("feed", { limit }),
  changes: (since = 0) => request<{ epoch: number; changes: ChangeRow[] }>("changes", { since }),
  search: (q: string, kind?: string) => request<{ query: string; hits: FindHit[] }>("search", { q, kind }),
  graph: (seed: string, depth: number, limit: number, kinds: readonly GraphEdgeKind[]) => request<GraphView>("graph", { seed, depth, limit, kinds: kinds.join(",") }),
  flow: (lens: FlowLens, opts: { expand?: readonly string[]; seed?: string; depth?: number; limit?: number } = {}) =>
    request<FlowView>("flow", { lens, expand: opts.expand?.join(","), seed: opts.seed, depth: opts.depth, limit: opts.limit }),
  symbol: (handle: string) => request<SymbolDetail>(`symbol/${encodeURIComponent(handle)}`),
  file: (path: string) => request<FileDetail>("file", { path }),
  modules: () => request<ModuleMatrix>("modules"),
  usage: (since?: string, tool?: string, session?: string) => request<UsageSummary>("usage", { since, tool, session, limit: 400 }),
  usageTrace: (limit = 200, since?: string, tool?: string, session?: string) => request<{ calls: TraceRow[] }>("usage/trace", { limit, since, tool, session }),
  usageSessions: (limit = 60, since?: string) => request<{ sessions: SessionStat[] }>("usage/sessions", { limit, since }),
  hotspots: (limit = 40) => request<{ hotspots: Hotspot[] }>("hotspots", { limit }),
  context: (task: string, budget: number) => request<ContextResult>("context", { task, budget }),
  check: (mode: "diff" | "all" = "diff") => request<CheckResult>("check", { mode }),
  impact: (target: string, depth = 3) => request<ImpactResult>("impact", { target, depth }),
  notes: (handle?: string) => request<{ notes: NoteRecord[] }>("notes", { handle }),
  addNote: (handle: string, text: string) =>
    request<NoteRecord>("notes", undefined, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ handle, text }) }),
  removeNote: (id: number) => request<{ removed: number }>(`notes/${id}`, undefined, { method: "DELETE" }),
  map: (scope: MapScope) => request<MapState>("map", mapScope(scope)),
  mapNode: (id: string, scope: MapScope) => request<NodeDetailResponse>(`map/node/${encodeURIComponent(id)}`, mapScope(scope)),
  mapBranchDiff: (req: string, scope: MapScope) => request<{ req: string; diff: string }>("map/branch-diff", { req, ...mapScope(scope) }),
  mapSnapshots: (scope: MapScope) => request<{ snapshots: MapSnapshot[] }>("map/snapshots", mapScope(scope)),
  mapAction: (body: MapActionBody, scope: MapScope) => post<MapReply>("map/action", body, scope),
  mapRequest: (body: PageRequest, scope: MapScope) => post<{ ok: boolean; req: string; id: number }>("map/request", body, scope),
  mapNote: (body: { node: string; note?: string; dismissProposal?: boolean }, scope: MapScope) => post<{ ok: boolean; text: string }>("map/note", body, scope),
  mapDismiss: (node: string, scope: MapScope) => post<{ ok: boolean; text: string }>("map/dismiss", { node }, scope),
  mapKeep: (node: string, scope: MapScope) => post<{ ok: boolean; text: string }>("map/keep", { node }, scope),
  mapGoal: (text: string, scope: MapScope) => post<{ ok: boolean }>("map/goal", { text }, scope),
  mapSeed: (scope: MapScope) => post<{ ok: boolean; topics?: number }>("map/seed", {}, scope),
};
