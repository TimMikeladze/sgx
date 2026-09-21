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
import type { CallRow, LogLine, Preview, RunDetail, RunSummary } from "../../runs.ts";
import type { LiveEvent, StreamInfo } from "../../../harness/live.ts";
import type { Shot } from "../../../harness/capture.ts";
import type { InboxEntry } from "../../../harness/owner.ts";
import type { RunState } from "../../../harness/run.ts";
import type { TaskRun } from "../../../harness/types.ts";
import { currentRepo } from "./repo";

export type { CallRow, InboxEntry, LiveEvent, LogLine, Preview, RunDetail, RunState, RunSummary, Shot, StreamInfo, TaskRun };

export type { ConceptHit, ConceptRow, CostEstimate, EnrichCoverage, EnrichResult, FederatedWhere, WhereResult, WorkspaceConcept };
export type { AuthorRow, CheckResult, CommitDetail, CommitRow, ContextResult, FeedResult, FileDetail, FindHit, FlowEdge, FlowLens, FlowNode, FlowView, GhIssue, GitOverview, GraphEdgeKind, GraphNode, GraphStats, GraphView, Hotspot, ImpactResult, ModuleMatrix, NoteRecord, Overview, OwnerRow, PullReview, PullSummary, StoredRepo, SymbolDetail, WorkspaceOverview };
export type { FeedEvent } from "../../api.ts";
export type { SessionStat, TraceRow, UsageSummary };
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
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiRequestError(res.status, body.error ?? res.statusText);
  return body as T;
}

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
  runs: () => request<{ runs: RunSummary[] }>("runs"),
  run: (id: string, log = 200) => request<RunDetail>(`runs/${encodeURIComponent(id)}`, { log }),
  runStream: (id: string, stream: string, limit = 500) => request<{ stream: string; events: LiveEvent[] }>(`runs/${encodeURIComponent(id)}/live/${encodeURIComponent(stream)}`, { limit }),
  runCalls: (id: string, task?: string) => request<{ calls: CallRow[] }>(`runs/${encodeURIComponent(id)}/calls`, { task }),
  runCommit: (id: string, sha: string) => request<{ sha: string; stat: string; patch: string; truncated: boolean }>(`runs/${encodeURIComponent(id)}/commit/${encodeURIComponent(sha)}`),
  answer: (id: string, question: string, answer: string) =>
    request<InboxEntry>(`runs/${encodeURIComponent(id)}/inbox`, undefined, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: question, answer }) }),
  startPreview: (id: string) => request<Preview>(`runs/${encodeURIComponent(id)}/preview/start`, undefined, { method: "POST" }),
  capture: (id: string, url?: string) =>
    request<{ shots: Shot[] } | { skipped: string }>(`runs/${encodeURIComponent(id)}/shots`, undefined, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(url ? { url } : {}) }),
  removeNote: (id: number) => request<{ removed: number }>(`notes/${id}`, undefined, { method: "DELETE" }),
};
