/**
 * Pure helpers over the `/api/map` state for the map screen: tree lookups, the session the Claude
 * Code mod reports, what waits on the human, timeline grouping and plan-step markers. Nothing here
 * touches the DOM, so it is unit-tested directly.
 */
import type { MapState, NodeDetailResponse } from "../../map-api.ts";
import type { FeedEvent as AgentFeedEvent, PageRequest } from "../../../map/agent.ts";
import type { ExportedMap, ExportedNode } from "../../../map/export.ts";
import type { InboxItem, MapNode, NodeKind } from "../../../map/map.ts";

export type { AgentFeedEvent, ExportedMap, InboxItem, MapNode, MapState, NodeDetailResponse, NodeKind, PageRequest };

// ---- the session the mod reports (mirrors mod/src/lib/session.ts) -----------------------------

export type PlanItem = { id: string; text: string; status: "pending" | "in_progress" | "completed"; active?: string };
export type AgentRun = { id: string; label: string; type: string; startedAt: number; endedAt?: number };
export type Branch = {
  req: string;
  nodeId?: string;
  question: string;
  agentId?: string;
  status: "running" | "done" | "failed";
  startedAt: number;
  endedAt?: number;
  answer?: string;
  adopted?: boolean;
  discarded?: boolean;
  worktree?: string;
  gitBranch?: string;
  diffStat?: { path: string; added: number; removed: number }[];
};
export type RequestState = { status: "running" | "done" | "failed"; at: number; how: "side" | "branch" | "main"; error?: string };
export interface Session {
  status: "idle" | "working" | "waiting";
  turn?: { id: string; prompt: string; startedAt: number; req?: string; tools: number; edited?: string[] };
  last?: { prompt: string; answer: string; durationMs: number; endedAt: number; reason: string; req?: string };
  now?: { title: string; at: number; file?: string };
  plan: PlanItem[];
  agents: AgentRun[];
  focus?: { node: string; at: number; why: string };
  touched: Record<string, "read" | "edit">;
  question?: { text: string; at: number };
  branches: Branch[];
  requests: Record<string, RequestState>;
}

const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const obj = <T extends object>(v: unknown): T => (v && typeof v === "object" && !Array.isArray(v) ? (v as T) : ({} as T));

/** The opaque session JSON with every list present, so the screens never null-check. */
export function normSession(raw: unknown): Session {
  const s = obj<Partial<Session>>(raw);
  return {
    ...s,
    status: s.status === "working" || s.status === "waiting" ? s.status : "idle",
    plan: arr<PlanItem>(s.plan),
    agents: arr<AgentRun>(s.agents),
    touched: obj<Record<string, "read" | "edit">>(s.touched),
    branches: arr<Branch>(s.branches),
    requests: obj<Record<string, RequestState>>(s.requests),
  };
}

// ---- kinds -------------------------------------------------------------------------------------

export const KIND: Record<NodeKind, { name: string; color: string | null }> = {
  topic: { name: "Topic", color: null },
  decision: { name: "Decision", color: "var(--m-decision)" },
  idea: { name: "Idea", color: "var(--m-idea)" },
  risk: { name: "Risk", color: "var(--m-risk)" },
  task: { name: "Task", color: "var(--m-task)" },
};
export const KINDS = Object.keys(KIND) as NodeKind[];
/** The status that settles each kind (filled icon). */
export const SETTLED: Partial<Record<NodeKind, string>> = { decision: "decided", idea: "accepted", risk: "resolved", task: "done" };
export const BRANCH_COLORS = ["var(--m-b0)", "var(--m-b1)", "var(--m-b2)", "var(--m-b3)", "var(--m-b4)", "var(--m-b5)", "var(--m-b6)", "var(--m-b7)"];

// ---- tree index --------------------------------------------------------------------------------

export interface TreeIndex {
  root: MapNode;
  byId: Map<string, MapNode>;
  parent: Map<string, MapNode>;
  /** Every node, root first, depth-first. */
  all: MapNode[];
}

export function indexTree(root: MapNode): TreeIndex {
  const byId = new Map<string, MapNode>();
  const parent = new Map<string, MapNode>();
  const all: MapNode[] = [];
  const walk = (n: MapNode) => {
    byId.set(n.id, n);
    all.push(n);
    for (const c of n.children) {
      parent.set(c.id, n);
      walk(c);
    }
  };
  walk(root);
  return { root, byId, parent, all };
}

/** Root first, the node last. */
export function pathTo(t: TreeIndex, id: string): MapNode[] {
  const out: MapNode[] = [];
  for (let n = t.byId.get(id); n; n = t.parent.get(n.id)) out.unshift(n);
  return out;
}

/** Index of the top-level branch a node sits under; -1 for the root. */
export function branchOf(t: TreeIndex, id: string): number {
  const p = pathTo(t, id);
  return p.length < 2 ? -1 : t.root.children.findIndex((c) => c.id === p[1]!.id);
}

export const branchColor = (t: TreeIndex, id: string): string => {
  const b = branchOf(t, id);
  return b < 0 ? "var(--tx)" : BRANCH_COLORS[b % BRANCH_COLORS.length]!;
};

export const colorOf = (t: TreeIndex, n: MapNode): string => KIND[n.kind]?.color ?? branchColor(t, n.id);

export const countAll = (n: MapNode): number => n.children.reduce((a, c) => a + 1 + countAll(c), 0);

/** The line under a typed node's label. */
export function subline(n: MapNode): string {
  if (n.flags.includes("suggested")) return "suggested concept";
  switch (n.kind) {
    case "decision":
      return n.status === "decided" ? (n.chosen ? `→ ${n.chosen}` : "decided") : n.options.length ? `${n.options.length} options, your call` : "open";
    case "idea":
      return n.status === "proposed" ? "suggested" : n.status;
    case "risk":
      return n.status === "resolved" ? "resolved" : "open risk";
    case "task":
      return n.status;
    default:
      return "";
  }
}

/** Files a node's anchors name, for matching the session's touched files. */
export const anchorFiles = (n: MapNode): string[] => n.anchors.filter((a) => a.kind === "file" || a.kind === "document").map((a) => a.target);

const fileHit = (f: string, path: string) => path === f || path.endsWith(`/${f.replace(/^\.\//, "")}`) || f.endsWith(`/${path}`);

/** `edit` when sgx saw an edit under the node (or the mod reports one on its files), `read` for reads. */
export function touchedState(n: MapNode, edited: ReadonlySet<string>, touched: Record<string, "read" | "edit">): "edit" | "read" | null {
  if (edited.has(n.id)) return "edit";
  let s: "read" | null = null;
  for (const f of anchorFiles(n)) {
    for (const [p, k] of Object.entries(touched)) {
      if (!fileHit(f, p)) continue;
      if (k === "edit") return "edit";
      s = "read";
    }
  }
  return s;
}

// ---- what waits on the human -------------------------------------------------------------------

export interface Needs {
  decisions: MapNode[];
  ideas: MapNode[];
  risks: MapNode[];
  notes: MapNode[];
  suggested: MapNode[];
  asks: InboxItem[];
  branches: Branch[];
  question: Session["question"] | null;
  count: number;
}

export function needsOf(t: TreeIndex, inbox: InboxItem[], session: Session): Needs {
  const nodes = t.all.filter((n) => n.id !== "root");
  const decisions = nodes.filter((n) => n.kind === "decision" && n.status === "open");
  const ideas = nodes.filter((n) => n.kind === "idea" && n.status === "proposed" && !n.flags.includes("suggested"));
  const risks = nodes.filter((n) => n.kind === "risk" && n.status === "open");
  const notes = nodes.filter((n) => n.proposedNote);
  const suggested = nodes.filter((n) => n.flags.includes("suggested"));
  const asks = inbox.filter((i) => i.kind === "ask");
  const branches = session.branches.filter((b) => b.status === "done" && !b.adopted && !b.discarded);
  const question = session.status === "waiting" ? (session.question ?? { text: "Claude is asking you something in the terminal", at: 0 }) : null;
  // Risks are listed but do not count: they wait on work, not on a choice.
  const count = decisions.length + ideas.length + notes.length + suggested.length + asks.length + branches.length + (question ? 1 : 0);
  return { decisions, ideas, risks, notes, suggested, asks, branches, question, count };
}

// ---- prompts, goal, timeline -------------------------------------------------------------------

export const cleanPrompt = (t: string | undefined): string =>
  String(t ?? "")
    .replace(/\s*\[(?:codemap|sgx) r-[\w-]+\]/, "")
    .replace(/^From the (?:codemap|map) page:\s*/, "From the map: ")
    .trim();

/** A typed prompt long enough to be a task (not "now what?"), and not one the page sent. */
export const isTask = (t: string | undefined): boolean =>
  !!t && t.length >= 30 && !/\[(?:codemap|sgx) r-/.test(t) && !/^From the (?:codemap|map) page/.test(t) && !/^I explored a branch/.test(t);

/** The pinned goal, else the last real task. */
export function goalText(goal: MapState["goal"], feed: AgentFeedEvent[]): { text: string; pinned: boolean } {
  if (goal?.text) return { text: goal.text, pinned: true };
  const last = [...feed].reverse().find((e) => e.kind === "prompt" && isTask(e.title));
  return { text: last?.title ?? "", pinned: false };
}

export interface TurnGroup {
  key: string;
  /** Whether the events came from one agent turn (vs. loose edits from the page). */
  turn: boolean;
  events: AgentFeedEvent[];
}

/** Feed events grouped by turn, newest group first. Events without a turn split at each prompt. */
export function turnGroups(feed: AgentFeedEvent[]): TurnGroup[] {
  const out: (TurnGroup & { raw: string | null })[] = [];
  let cur: (TurnGroup & { raw: string | null }) | null = null;
  for (const ev of feed) {
    const raw = ev.turnId || null;
    if (!cur || cur.raw !== raw || (!raw && ev.kind === "prompt")) {
      cur = { raw, key: raw ?? `x-${ev.id}`, turn: !!raw, events: [] };
      out.push(cur);
    }
    cur.events.push(ev);
  }
  return out.reverse().map(({ raw: _raw, ...g }) => g);
}

/** "read 3 files, edited 1, ran 2 commands" from a turn's activity titles. */
export function activitySummary(acts: { title: string }[]): string {
  const count = (re: RegExp) => acts.filter((a) => re.test(a.title)).length;
  const reads = count(/^Reading/);
  const edits = count(/^(Editing|Writing)/);
  const searches = count(/^(Searching|Listing)/);
  const runs = count(/^Running/);
  return [
    reads && `read ${reads} file${reads > 1 ? "s" : ""}`,
    edits && `edited ${edits}`,
    searches && `${searches} search${searches > 1 ? "es" : ""}`,
    runs && `ran ${runs} command${runs > 1 ? "s" : ""}`,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * Plan steps that name a topic: node id → step number and status. Each step marks one node: the
 * longest label it mentions, else the most specific node anchoring a file it mentions.
 */
export function stepsByNode(t: TreeIndex, plan: PlanItem[]): Map<string, { n: number; status: PlanItem["status"] }> {
  const out = new Map<string, { n: number; status: PlanItem["status"] }>();
  const nodes = t.all.filter((n) => n.id !== "root");
  plan.forEach((p, i) => {
    const text = p.text.toLowerCase();
    const byLabel = nodes.filter((n) => n.label.length >= 4 && text.includes(n.label.toLowerCase())).sort((a, b) => b.label.length - a.label.length);
    const byFile = nodes
      .filter((n) =>
        anchorFiles(n).some((f) => {
          const base = (f.split("/").pop() ?? "").toLowerCase();
          return base.length >= 4 && text.includes(base);
        }),
      )
      .sort((a, b) => pathTo(t, b.id).length - pathTo(t, a.id).length);
    const hit = [...byLabel, ...byFile].find((n) => !out.has(n.id));
    if (hit) out.set(hit.id, { n: i + 1, status: p.status });
  });
  return out;
}

// ---- page requests -----------------------------------------------------------------------------

export const ASK_LABEL: Record<PageRequest["kind"], string> = {
  explain: "Explain",
  diagram: "Diagram",
  map: "Expand",
  ideas: "Ideas",
  risks: "Risks",
  ask: "Question",
  prompt: "Message",
  decide: "Decision",
  accept: "Idea",
  branch: "Branch",
  adopt: "Adopt",
  discard: "Discard",
};

/** Questions about a topic answer on the side when the mod can fork the session, so the main work never waits. */
export const SIDE_KINDS: readonly PageRequest["kind"][] = ["explain", "diagram", "map", "ideas", "risks", "ask"];

export interface Pending {
  kind: PageRequest["kind"];
  nodeId?: string;
  since: number;
  mode?: "side" | "main";
}

/** What a request the page sent is doing now, or null once it is done. */
export function requestState(req: string, p: Pending, session: Session, queue: { req: string }[], now = Date.now()): string | null {
  const side = session.requests[req];
  if (side?.status === "done" || side?.status === "failed") return null;
  if (session.last?.req === req) return null;
  if (now - p.since > 30 * 60_000) return null;
  if (side?.status === "running") return side.how === "branch" ? "Branch running" : side.how === "side" ? "Answering on the side" : "Waiting for Claude";
  if (session.turn?.req === req) return "Claude is working on it";
  if (queue.some((q) => q.req === req)) return "Queued for the agent";
  return p.mode === "side" ? "Starting on the side" : "Waiting for an agent to pick it up";
}

// ---- history -----------------------------------------------------------------------------------

/** A snapshot's exported tree as map nodes, for read-only rendering. */
export function fromExported(m: ExportedMap): MapNode {
  const conv = (n: ExportedNode, parent: string | null): MapNode => ({
    id: n.id,
    parent,
    label: n.label,
    kind: n.kind ?? "topic",
    status: n.status ?? "",
    note: n.note ?? "",
    options: n.options ?? [],
    chosen: n.chosen ?? "",
    flags: n.flags ?? [],
    ownerAgent: "",
    createdBy: "agent",
    doc: "",
    mermaid: "",
    proposedNote: "",
    anchors: (n.anchors ?? []).map((a) => ({ ...a, bodyHash: "" })),
    children: (n.children ?? []).map((c) => conv(c, n.id)),
  });
  return { ...conv({ id: "root", label: m.title, children: m.nodes }, null), createdBy: "agent" };
}
