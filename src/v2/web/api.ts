/** The typed client for /api: one function per route, with the response shapes the screens read. */
import type { Area, AreaEdge, Atlas } from "../areas.ts";
import type { Answer } from "../ask.ts";
import type { doctor } from "../doctor.ts";
import type { LearnResult } from "../learn.ts";
import type { Metrics } from "../feedback.ts";
import type { FileBrief } from "../brief.ts";
import type { AnchorState, Freshness, Note } from "../notes.ts";
import type { ReviewPacket } from "../review.ts";
import type { ActivityItem, NeedItem } from "../server.ts";
import type { Digest } from "../handoff.ts";
import type { Explained } from "../ask.ts";
import type { RelayEntry } from "../relay.ts";
import type { Session } from "../sessions.ts";
import type { GNode, Neighbourhood } from "../graph.ts";
import type { SavedReview } from "../reviews.ts";
import type { AreaFile, HostWiring, MemoryState, Source, SourceNote, SourceSymbol, TreeFile } from "../explore.ts";

export type { ActivityItem, Answer, Area, AreaFile, Digest, Explained, AreaEdge, Atlas, FileBrief, HostWiring, MemoryState, NeedItem, Neighbourhood, ReviewPacket, SavedReview, Source, SourceNote, SourceSymbol, TreeFile };
export type GraphNode = GNode;

export type SessionRow = Omit<Session, "events"> & { state: "working" | "ended" };
export type FullSession = Session & { state: "working" | "ended" };
export type NoteView = Note & { freshness: Freshness; anchorStates: AnchorState[]; area: string };

export interface Overview {
  atlas: Atlas;
  sessions: SessionRow[];
  needs: NeedItem[];
  /** Notes in .sgx/notes that are not retired. */
  notes: number;
  memory: MemoryState;
  author: string;
  activity: ActivityItem[];
  gaps: { key: string; purpose: string; commits90: number; sessions14: number }[];
  digest: Digest;
  team: RelayEntry[];
  relay: { url: string; fetched: number; error?: string } | null;
}

export interface AreaDetail {
  area: Area;
  incoming: AreaEdge[];
  outgoing: AreaEdge[];
  notes: NoteView[];
  sessions: SessionRow[];
  files: AreaFile[];
  edges: { from: string; to: string; count: number }[];
}

export interface SessionDetail {
  session: FullSession;
  areas: string[];
  lastEdit: number;
  testedAfter: boolean;
  notes: NoteView[];
  /** Notes sgx put in the session's context, oldest first. */
  shown: { slug: string; kind: Note["kind"]; title: string; ts: number }[];
}

export type ToolName = "start" | "prompt" | "open" | "ask" | "brief" | "graph" | "trace" | "impact" | "review";

/** The project this page shows: `?p=<id>` (docs/v2/project-switcher.md); empty is the one the server started in. */
export const PROJECT = new URLSearchParams(location.search).get("p") ?? "";

/** `/api/<path>` for this page's project. */
export function apiUrl(path: string): string {
  const u = `/api/${path}`;
  return PROJECT ? `${u}${u.includes("?") ? "&" : "?"}p=${encodeURIComponent(PROJECT)}` : u;
}

export interface ProjectRow {
  id: string;
  name: string;
  root: string;
  opened: number;
  /** Already open in this server, so switching to it won't index first. */
  open: boolean;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(apiUrl(path));
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `${res.status} on /api/${path}`);
  return (await res.json()) as T;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(apiUrl(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${res.status} on /api/${path}`);
  return data;
}

const enc = encodeURIComponent;

export const api = {
  health: () => get<{ warnings: string[] }>("health"),
  overview: () => get<Overview>("overview"),
  area: (key: string) => get<AreaDetail>(`area?key=${enc(key)}`),
  session: (id: string) => get<SessionDetail>(`session?id=${enc(id)}`),
  sessions: () => get<SessionRow[]>("sessions"),
  notes: () => get<NoteView[]>("notes"),
  note: (slug: string) => get<{ note: NoteView; brief: FileBrief[]; commitsSince: { sha: string; subject: string; author: string; ts: number; insertions: number; deletions: number }[]; supersededBy: string[]; delivered: string; shownTo: number }>(`note?slug=${enc(slug)}`),
  editNote: (slug: string, change: { title?: string; kind?: Note["kind"]; body?: string; anchors?: string[] }) => post<Note>("note/edit", { slug, ...change }),
  supersede: (slug: string, n: { kind: Note["kind"]; title: string; body: string; anchors: string[] }) => post<{ note: Note; retired: Note }>("note/supersede", { slug, ...n }),
  reanchor: (slug: string) => post<{ moved: { from: string; to: string; how: string }[]; ambiguous: string[] }>("note/reanchor", { slug }),
  handoff: async (id: string) => (await fetch(apiUrl(`session/handoff?id=${enc(id)}`))).text(),
  digestMarkdown: async (days = 7) => (await fetch(apiUrl(`digest?days=${days}&format=md`))).text(),
  explain: (q: string) => post<Explained>("ask/explain", { q }),
  graphMermaid: async (id: string) => (await fetch(apiUrl(`graph?id=${enc(id)}&format=mermaid`))).text(),
  review: (base = "") => get<ReviewPacket>(`review${base ? `?base=${enc(base)}` : ""}`),
  reviewMarkdown: async (base = "") => (await fetch(apiUrl(`review?format=pr${base ? `&base=${enc(base)}` : ""}`))).text(),
  ask: (q: string) => get<Answer>(`ask?q=${enc(q)}`),
  graph: (id: string, all = false) => get<Neighbourhood>(`graph?id=${enc(id)}${all ? "&all=1" : ""}`),
  graphSearch: (q: string) => get<GNode[]>(`graph/search?q=${enc(q)}`),
  reviews: () => get<Omit<SavedReview, "body">[]>("reviews"),
  distill: (id: string) => post<{ written: Note[]; rejected: string[]; model: string }>("session/distill", { id }),
  saveReview: (verdict: SavedReview["verdict"], comment: string) => post<SavedReview>("review/save", { verdict, comment }),
  setStatus: (slug: string, status: Note["status"]) => post<Note>("note/status", { slug, status }),
  answer: (slug: string, choice: string) => post<Note>("note/answer", { slug, choice }),
  tree: () => get<TreeFile[]>("tree"),
  source: (path: string) => get<Source>(`source?path=${enc(path)}`),
  doctor: () => get<ReturnType<typeof doctor>>("doctor"),
  learning: () => get<LearnResult>("learning"),
  learn: (action: "scan" | "promote" | "dismiss", slug?: string) => post<LearnResult>("learning", { action, slug }),
  metrics: () => get<Metrics>("metrics"),
  wiring: () => get<HostWiring[]>("wiring"),
  tool: (name: ToolName, input: string) => get<{ name: string; text: string }>(`tool?name=${name}&input=${enc(input)}`),
  projects: async () => {
    const res = await fetch("/api/projects");
    if (!res.ok) throw new Error(`${res.status} on /api/projects`);
    return (await res.json()) as { home: string; picker: boolean; projects: ProjectRow[] };
  },
  folders: async (path: string) => {
    const res = await fetch(`/api/folders?path=${encodeURIComponent(path)}`);
    if (!res.ok) throw new Error(`${res.status} on /api/folders`);
    return (await res.json()) as { dir: string; entries: { name: string; path: string; repo: boolean }[]; more: boolean };
  },
  /** Opens the machine's folder dialog; null when it was cancelled. */
  pickFolder: async () => {
    const res = await fetch("/api/pick-folder", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const data = (await res.json().catch(() => ({}))) as { path?: string | null; error?: string };
    if (!res.ok) throw new Error(data.error ?? `${res.status} on /api/pick-folder`);
    return data.path ?? null;
  },
  addProject: async (path: string) => {
    const res = await fetch("/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
    const data = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    if (!res.ok || !data.id) throw new Error(data.error ?? `${res.status} on /api/projects`);
    return data.id;
  },
  createNote: (n: { kind: Note["kind"]; title: string; body: string; anchors: string[] }) => post<{ note: Note; unknown: string[] }>("note", n),
};
