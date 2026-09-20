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

export type { CheckResult, ContextResult, FeedResult, FileDetail, FindHit, FlowEdge, FlowLens, FlowNode, FlowView, GraphEdgeKind, GraphNode, GraphStats, GraphView, Hotspot, ImpactResult, ModuleMatrix, NoteRecord, Overview, SymbolDetail };
export type { FeedEvent } from "../../api.ts";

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
  const res = await fetch(`/api/${path}${qs.size ? `?${qs}` : ""}`, init);
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiRequestError(res.status, body.error ?? res.statusText);
  return body as T;
}

export const api = {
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
  hotspots: (limit = 40) => request<{ hotspots: Hotspot[] }>("hotspots", { limit }),
  context: (task: string, budget: number) => request<ContextResult>("context", { task, budget }),
  check: (mode: "diff" | "all" = "diff") => request<CheckResult>("check", { mode }),
  impact: (target: string, depth = 3) => request<ImpactResult>("impact", { target, depth }),
  notes: (handle?: string) => request<{ notes: NoteRecord[] }>("notes", { handle }),
  addNote: (handle: string, text: string) =>
    request<NoteRecord>("notes", undefined, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ handle, text }) }),
  removeNote: (id: number) => request<{ removed: number }>(`notes/${id}`, undefined, { method: "DELETE" }),
};
