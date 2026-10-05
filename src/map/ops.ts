/**
 * One action surface for the map, shared by the MCP `mindmap` tool, `sgx mindmap` and the UI's
 * `/api/map` (docs/companion.md §6). Every write goes through here so policy (gates, records,
 * frozen flags) and the committed `.sgx/map.json` stay consistent whoever made the change.
 */
import type { Graph } from "../db/graph.ts";
import { impact, resolveTargets, type ImpactResult } from "../analysis/impact.ts";
import { flatten, type Actor, type Flag, type MapNode, type MapStore, type NodeFields, type NodeKind, type Option, type Result } from "./map.ts";
import { approve, saveMapFile, updateWithPolicy } from "./policy.ts";
import { tagOf, toAscii, toOutline } from "./render.ts";
import { staleAnchors } from "./stale.ts";

export const ACTIONS = ["view", "show", "add", "update", "remove", "move", "focus", "decide", "freeze", "unfreeze", "approve", "claim", "release"] as const;
export type Action = (typeof ACTIONS)[number];

export interface MapArgs {
  action: Action;
  node?: string;
  label?: string;
  parent?: string;
  note?: string;
  kind?: NodeKind;
  status?: string;
  options?: (Option | string)[];
  chosen?: string;
  symbols?: string[];
  files?: string[];
  concepts?: string[];
  documents?: string[];
  /** freeze: `ask` makes it ask-first instead of frozen. */
  ask?: boolean;
}

export interface MapReply {
  ok: boolean;
  text: string;
  node?: MapNode;
}

const WRITES = new Set<Action>(["add", "update", "remove", "move", "decide", "freeze", "unfreeze", "approve", "claim", "release"]);

function fields(a: MapArgs): NodeFields {
  const f: NodeFields = {};
  if (a.label !== undefined && a.action !== "add") f.label = a.label;
  if (a.note !== undefined) f.note = a.note;
  if (a.kind !== undefined) f.kind = a.kind;
  if (a.status !== undefined) f.status = a.status;
  if (a.options !== undefined) f.options = a.options;
  if (a.chosen !== undefined) f.chosen = a.chosen;
  if (a.symbols !== undefined) f.symbols = a.symbols;
  if (a.files !== undefined) f.files = a.files;
  if (a.concepts !== undefined) f.concepts = a.concepts;
  if (a.documents !== undefined) f.documents = a.documents;
  return f;
}

/** The symbol ids a node's anchors reach, for impact. */
function anchorTargets(graph: Graph, node: MapNode): string[] {
  return node.anchors.filter((a) => a.kind === "symbol" || a.kind === "file").map((a) => a.target);
}

export interface NodeDetail {
  node: MapNode;
  path: string[];
  stale: { target: string; state: string }[];
  impact: ImpactResult | null;
  symbols: { handle: string; qualname: string; path: string; line: number; signature: string }[];
}

/** A node with what sgx knows about its anchors: where they are, who calls them, which tests cover them. */
export function nodeDetail(store: MapStore, graph: Graph | null, node: MapNode): NodeDetail {
  const path: string[] = [];
  for (let at: MapNode | undefined = node; at && at.id !== "root"; at = at.parent ? store.find(at.parent) : undefined) path.unshift(at.label);
  const stale = staleAnchors(store).filter((s) => s.node === node.id).map((s) => ({ target: s.target, state: s.state }));
  if (!graph) return { node, path, stale, impact: null, symbols: [] };
  const handles = node.anchors.filter((a) => a.kind === "symbol").map((a) => a.target);
  const symbols = handles.length
    ? graph
        .stmt<{ handle: string; qualname: string; path: string; line: number; signature: string }, [string]>(
          "SELECT s.handle, s.qualname, f.path, s.start_line AS line, s.signature FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.handle IN (SELECT value FROM json_each(?))",
        )
        .all(JSON.stringify(handles))
    : [];
  const targets = anchorTargets(graph, node).filter((t) => !stale.some((s) => s.target === t && s.state === "dangling"));
  const found = targets.length ? resolveTargets(graph, targets) : null;
  return { node, path, stale, impact: found && "symbols" in found && found.symbols.length ? impact(graph, found.symbols, 2) : null, symbols };
}

export function renderDetail(d: NodeDetail): string {
  const n = d.node;
  const lines = [`${tagOf(n)}${d.path.join(" / ")} [${n.id}]`];
  if (n.note) lines.push(n.note);
  if (n.options.length) lines.push(`options: ${n.options.map((o) => `${o.label === n.chosen ? "✓ " : ""}${o.label}${o.note ? ` (${o.note})` : ""}`).join(" | ")}`);
  for (const s of d.symbols) lines.push(`symbol ${s.handle} ${s.qualname}  ${s.path}:${s.line}`);
  for (const a of n.anchors.filter((x) => x.kind !== "symbol")) lines.push(`${a.kind} ${a.target}`);
  for (const s of d.stale) lines.push(`~${s.state} ${s.target}`);
  if (d.impact) {
    lines.push(`callers: ${d.impact.callerCount} in ${d.impact.callerFiles} files${d.impact.callers.some((c) => c.qualname) ? ` — ${d.impact.callers.filter((c) => c.qualname).slice(0, 5).map((c) => c.qualname).join(", ")}` : ""}`);
    if (d.impact.tests.length) lines.push(`tests: ${d.impact.tests.slice(0, 6).join(" ")}`);
    if (d.impact.documents.length) lines.push(`documents: ${d.impact.documents.map((x) => x.path).join(" ")}`);
  }
  if (n.children.length) lines.push(`children: ${n.children.map((c) => `${c.label} [${c.id}]`).join(", ")}`);
  return lines.join("\n");
}

function reply(r: Result, store: MapStore): MapReply {
  return { ok: r.ok, text: r.message, ...(r.ok && r.node ? { node: r.node } : {}) };
}

function setFlag(store: MapStore, ref: string, flag: Flag | null, actor: Actor): Result {
  const node = store.find(ref);
  if (!node || node.id === "root") return { ok: false, message: `no node matches "${ref}"` };
  const others = node.flags.filter((f) => f === "suggested");
  return store.update(node.id, { flags: flag ? [...others, flag] : others }, actor);
}

/**
 * Run one map action. `graph` is the repository graph for a repository map and null for a project
 * or workspace map; `root` is where `.sgx/map.json` is written.
 */
export async function runMapAction(store: MapStore, graph: Graph | null, args: MapArgs, actor: Actor = {}, root?: string): Promise<MapReply> {
  const need = (what: string): MapReply | null => (args.node?.trim() ? null : { ok: false, text: `${args.action} needs a node (${what})` });
  let out: MapReply;
  switch (args.action) {
    case "view": {
      if (store.count() === 0) return { ok: true, text: "the map is empty — add topics with action add (anchor them with symbols or files), or run `sgx mindmap seed`" };
      const stale = staleAnchors(store);
      const focus = store.currentFocus();
      const text = [toOutline(store.tree(), 12000), ...(stale.length ? ["", `stale: ${[...new Set(stale.map((s) => `${s.label} [${s.node}] ~${s.state}`))].join(", ")}`] : []), ...(focus ? [`focus: ${focus.label} [${focus.id}]`] : [])].join("\n");
      return { ok: true, text };
    }
    case "show": {
      const node = args.node ? store.find(args.node) : undefined;
      if (!node || node.id === "root") return { ok: false, text: `no node matches "${args.node ?? ""}"` };
      return { ok: true, text: renderDetail(nodeDetail(store, graph, node)), node };
    }
    case "add":
      if (!args.label?.trim()) return { ok: false, text: "add needs a label" };
      out = reply(store.add(args.label, args.parent || "root", fields(args), actor), store);
      break;
    case "update":
      out = need("id, label or path") ?? reply(await updateWithPolicy(store, graph, args.node!, fields(args), actor), store);
      break;
    case "decide": {
      const missing = need("the decision");
      if (missing) return missing;
      if (!args.chosen?.trim()) return { ok: false, text: "decide needs chosen" };
      const node = store.find(args.node!);
      if (!node || node.kind !== "decision") return { ok: false, text: node ? `"${node.label}" is a ${node.kind}, not a decision` : `no node matches "${args.node}"` };
      const match = node.options.find((o) => o.label.toLowerCase() === args.chosen!.trim().toLowerCase());
      out = reply(await updateWithPolicy(store, graph, node.id, { chosen: match?.label ?? args.chosen, status: "decided" }, actor), store);
      break;
    }
    case "remove":
      out = need("id, label or path") ?? reply(store.remove(args.node!, actor), store);
      break;
    case "move":
      out = need("id, label or path") ?? reply(store.move(args.node!, args.parent || "root", actor), store);
      break;
    case "focus":
      return need("id, label or path") ?? reply(store.focus(args.node!, actor), store);
    case "freeze":
    case "unfreeze": {
      const missing = need("id, label or path");
      if (missing) return missing;
      const flag = args.action === "unfreeze" ? null : args.ask ? "ask-first" : "frozen";
      const r = setFlag(store, args.node!, flag, actor);
      out = r.ok && r.node ? { ok: true, text: flag ? `"${r.node.label}" is ${flag}: edits to its code ${flag === "frozen" ? "are refused" : "wait for your approval"}` : `"${r.node.label}" is open for edits again`, node: r.node } : reply(r, store);
      break;
    }
    case "approve":
      out = need("id, label or path") ?? reply(approve(store, args.node!, actor), store);
      break;
    case "claim":
    case "release": {
      const missing = need("id, label or path");
      if (missing) return missing;
      const node = store.find(args.node!);
      if (!node || node.id === "root") return { ok: false, text: `no node matches "${args.node}"` };
      const agent = actor.agent || actor.session || "agent";
      if (args.action === "claim" && node.ownerAgent && node.ownerAgent !== agent) return { ok: false, text: `"${node.label}" is claimed by ${node.ownerAgent}` };
      out = reply(store.update(node.id, { ownerAgent: args.action === "claim" ? agent : "" }, actor), store);
      break;
    }
    default:
      return { ok: false, text: `unknown action "${String(args.action)}" (use ${ACTIONS.join(", ")})` };
  }
  if (out.ok && WRITES.has(args.action) && root) saveMapFile(store, root);
  return out;
}

/** Full ASCII view with staleness, for the CLI. */
export function renderTree(store: MapStore): string {
  return store.count() === 0 ? `${store.title}\n(empty — sgx mindmap seed)` : toAscii(store.tree(), { stale: staleAnchors(store) });
}

/** Nodes of a kind, optionally only the open ones, for `sgx mindmap decisions|risks|tasks|ideas`. */
export function listKind(store: MapStore, kind: NodeKind, open: boolean): MapNode[] {
  const openStatus: Record<NodeKind, string[]> = { topic: [], decision: ["open"], idea: ["proposed"], risk: ["open"], task: ["todo", "doing", "blocked"] };
  return store.all().filter((n) => n.kind === kind && (!open || openStatus[kind].includes(n.status)));
}

export { flatten };
