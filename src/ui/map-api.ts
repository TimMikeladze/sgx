/**
 * `/api/map/*` and `/api/agent/*` (docs/companion.md §7.3). The page reads the map with what sgx knows
 * about it and posts the human's edits and requests; the Claude Code mod posts what the agent is doing
 * and claims the requests only it can answer (side questions, branches). Everything is scoped by
 * `?scope=` (`repo`, default, or `workspace` when several repositories are served).
 */
import type { Graph } from "../db/graph.ts";
import { git } from "../git/git.ts";
import { AgentStore, REQUEST_KINDS, type FeedKind, type PageRequest } from "../map/agent.ts";
import { exportMap } from "../map/export.ts";
import type { MapStore, NodeFields } from "../map/map.ts";
import { ACTIONS, nodeDetail, runMapAction, type MapArgs } from "../map/ops.ts";
import { governedFiles, loadMapFile, saveMapFile } from "../map/policy.ts";
import { openRepoMap, openScopedMap } from "../map/scope.ts";
import { seedMap } from "../map/seed.ts";
import { staleAnchors } from "../map/stale.ts";
import type { OpenScope } from "../workspace/scope.ts";
import { ApiError } from "./api.ts";

export interface MapContext {
  store: MapStore;
  agent: AgentStore;
  /** The repository graph for a repository map; null for a workspace map. */
  graph: Graph | null;
}

/** The map a request addresses. */
export function mapContext(graph: Graph, scope: OpenScope, which: string | null): MapContext {
  if (which === "workspace" && scope.repos.length > 1) {
    const key = `workspace:${scope.workspace}`;
    return { store: openScopedMap(scope, key), agent: new AgentStore(scope.registry.db, key), graph: null };
  }
  const store = openRepoMap(graph);
  loadMapFile(store, graph.root);
  return { store, agent: new AgentStore(graph.db, ""), graph };
}

const MAX_SNAPSHOTS = 60;

/** Save the exported map as a `snapshot` event when it changed since the last one; keep the newest 60. */
export function snapshot(store: MapStore, prompt: string): boolean {
  const map = JSON.stringify(exportMap(store));
  const last = store.db
    .query<{ payload: string }, [string]>("SELECT payload FROM map_events WHERE scope = ? AND type = 'snapshot' ORDER BY id DESC LIMIT 1")
    .get(store.scope);
  if (last && (JSON.parse(last.payload) as { map: string }).map === map) return false;
  store.db
    .query("INSERT INTO map_events (scope, at, node, type, payload) VALUES (?, ?, '', 'snapshot', ?)")
    .run(store.scope, Date.now(), JSON.stringify({ prompt: prompt.slice(0, 300), nodes: store.count(), map }));
  store.db
    .query(`DELETE FROM map_events WHERE scope = ? AND type = 'snapshot' AND id NOT IN (SELECT id FROM map_events WHERE scope = ? AND type = 'snapshot' ORDER BY id DESC LIMIT ${MAX_SNAPSHOTS})`)
    .run(store.scope, store.scope);
  return true;
}

/** Everything the page renders, in one response. */
export function mapState(ctx: MapContext) {
  const { store, agent } = ctx;
  const focusEvent = store.db
    .query<{ node: string; at: number; type: string }, [string]>("SELECT node, at, type FROM map_events WHERE scope = ? AND type IN ('focus','read','edit') ORDER BY id DESC LIMIT 1")
    .get(store.scope);
  const trail = store.db
    .query<{ node: string }, [string]>("SELECT node FROM map_events WHERE scope = ? AND type IN ('focus','read','edit') ORDER BY id DESC LIMIT 40")
    .all(store.scope)
    .map((r) => r.node)
    .filter((n, i, a) => n && a.indexOf(n) === i)
    .slice(0, 8);
  const touched = store.db
    .query<{ node: string; type: string }, [string, number]>("SELECT DISTINCT node, type FROM map_events WHERE scope = ? AND type IN ('read','edit') AND at > ?")
    .all(store.scope, Date.now() - 12 * 3600_000);
  const inbox = store.inbox().filter((i) => !i.kind.startsWith("request:"));
  return {
    title: store.title,
    scope: store.scope === "" ? "repo" : store.scope,
    version: agent.version(),
    tree: store.tree(),
    count: store.count(),
    stale: staleAnchors(store),
    focus: focusEvent ? { node: focusEvent.node, at: focusEvent.at, why: focusEvent.type } : null,
    trail,
    edited: [...new Set(touched.filter((t) => t.type === "edit").map((t) => t.node))],
    needs: store.needsYou().map((n) => n.id),
    inbox,
    queue: agent.queued(),
    session: agent.get<Record<string, unknown>>("session"),
    goal: agent.get<{ text: string; at: number }>("goal"),
    feed: agent.feed(),
    agent: { connected: agent.modConnected() },
    snapshots: store.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM map_events WHERE scope = ? AND type = 'snapshot'").get(store.scope)!.n,
  };
}

async function nodeChanges(graph: Graph, files: string[]): Promise<{ stat: { path: string; added: number; removed: number }[]; diff: string }> {
  if (files.length === 0) return { stat: [], diff: "" };
  const stat = await git(graph.root, ["diff", "HEAD", "--numstat", "--", ...files]);
  const diff = await git(graph.root, ["diff", "HEAD", "--no-color", "--", ...files]);
  return {
    stat: stat.stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [a, r, path] = l.split("\t");
        return { path: path ?? "", added: Number(a) || 0, removed: Number(r) || 0 };
      }),
    diff: diff.stdout.slice(0, 60_000),
  };
}

type Json = Record<string, unknown>;

async function body(req: Request): Promise<Json> {
  const b = (await req.json().catch(() => null)) as unknown;
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new ApiError(400, "needs a JSON object body");
  return b as Json;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strs = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);

/** Map args from a JSON body, keeping only known fields. */
function mapArgs(b: Json): MapArgs {
  const action = str(b.action) as MapArgs["action"];
  if (!ACTIONS.includes(action)) throw new ApiError(400, `action must be one of ${ACTIONS.join(", ")}`);
  return {
    action,
    node: str(b.node),
    label: str(b.label),
    parent: str(b.parent),
    note: str(b.note),
    kind: str(b.kind) as MapArgs["kind"],
    status: str(b.status),
    options: Array.isArray(b.options) ? (b.options as MapArgs["options"]) : undefined,
    chosen: str(b.chosen),
    symbols: strs(b.symbols),
    files: strs(b.files),
    concepts: strs(b.concepts),
    documents: strs(b.documents),
    ask: b.ask === true,
  };
}

/**
 * Handle `map…` and `agent…` routes; returns null for any other route. `json` builds the response the
 * rest of the API uses.
 */
export async function mapRoute(route: string, req: Request, ctx: MapContext, json: (b: unknown, status?: number) => Response): Promise<Response | null> {
  const { store, agent, graph } = ctx;
  const root = graph?.root;
  const post = req.method === "POST";

  if (route === "map" && !post) return json(mapState(ctx));

  if (route.startsWith("map/node/") && !post) {
    const node = store.find(decodeURIComponent(route.slice("map/node/".length)));
    if (!node || node.id === "root") throw new ApiError(404, "no such node");
    const detail = nodeDetail(store, graph, node);
    const files = graph ? governedFiles(graph, { ...node, children: [] }) : [];
    return json({ ...detail, files, changes: graph ? await nodeChanges(graph, files) : { stat: [], diff: "" } });
  }

  if (route === "map/action" && post) {
    const r = await runMapAction(store, graph, mapArgs(await body(req)), { by: "human", agent: "page" }, root);
    if (r.ok) agent.push({ kind: "you", title: r.text, nodeId: r.node?.id });
    return json(r, r.ok ? 200 : 400);
  }

  if (route === "map/note" && post) {
    // The human edits a note, or settles a proposed rewrite (use it / keep mine).
    const b = await body(req);
    const node = str(b.node);
    if (!node) throw new ApiError(400, "needs { node }");
    const fields: NodeFields = {};
    if (str(b.note) !== undefined) fields.note = str(b.note);
    if (b.dismissProposal === true) fields.proposedNote = "";
    const r = store.update(node, fields, { by: "human" });
    if (r.ok && root) saveMapFile(store, root);
    return json({ ok: r.ok, text: r.message }, r.ok ? 200 : 400);
  }

  if (route === "map/request" && post) {
    const b = await body(req);
    const kind = str(b.kind) as PageRequest["kind"];
    if (!REQUEST_KINDS.includes(kind)) throw new ApiError(400, `kind must be one of ${REQUEST_KINDS.join(", ")}`);
    const r: PageRequest = {
      kind,
      ...(b.mode === "side" || b.mode === "main" ? { mode: b.mode } : {}),
      ...(str(b.nodeId) ? { nodeId: str(b.nodeId) } : {}),
      ...(strs(b.nodeIds)?.length ? { nodeIds: strs(b.nodeIds) } : {}),
      ...(str(b.question) ? { question: str(b.question) } : {}),
      ...(str(b.choice) ? { choice: str(b.choice) } : {}),
      ...(str(b.branch) ? { branch: str(b.branch) } : {}),
      ...(b.prototype === true ? { prototype: true } : {}),
      ...(str(b.req) ? { req: str(b.req) } : {}),
    };
    const needsMod = r.mode === "side" || kind === "branch" || kind === "adopt" || kind === "discard";
    if (needsMod && !agent.modConnected()) throw new ApiError(409, "side questions and branches need Claude Code with the sgx mod running");
    // The map records the human's answer at once; the request tells the agent about it.
    if (kind === "decide" && r.nodeId && r.choice) {
      const d = await runMapAction(store, graph, { action: "decide", node: r.nodeId, chosen: r.choice }, { by: "human", agent: "page" }, root);
      if (!d.ok) return json(d, 400);
      agent.push({ kind: "you", title: d.text, nodeId: r.nodeId });
    }
    if ((kind === "accept") && r.nodeId) {
      store.update(r.nodeId, { status: "accepted" }, { by: "human" });
      if (root) saveMapFile(store, root);
      agent.push({ kind: "you", title: "accepted the idea", nodeId: r.nodeId });
    }
    const queued = agent.request(r);
    if (kind === "prompt" && r.question) agent.push({ kind: "you", title: r.question.slice(0, 600), nodeId: r.nodeId });
    return json({ ok: true, req: queued.req, id: queued.id });
  }

  if (route === "map/dismiss" && post) {
    // Reject an idea or drop a suggested node.
    const b = await body(req);
    const n = store.find(str(b.node) ?? "");
    if (!n || n.id === "root") throw new ApiError(404, "no such node");
    const r = n.flags.includes("suggested") ? store.remove(n.id, { by: "human" }) : store.update(n.id, { status: n.kind === "idea" ? "rejected" : n.kind === "risk" ? "resolved" : undefined }, { by: "human" });
    if (r.ok && root) saveMapFile(store, root);
    return json({ ok: r.ok, text: r.message }, r.ok ? 200 : 400);
  }

  if (route === "map/keep" && post) {
    const b = await body(req);
    const n = store.find(str(b.node) ?? "");
    if (!n || n.id === "root") throw new ApiError(404, "no such node");
    const r = store.update(n.id, { flags: n.flags.filter((f) => f !== "suggested") }, { by: "human" });
    if (r.ok && root) saveMapFile(store, root);
    return json({ ok: r.ok, text: r.message });
  }

  if (route === "map/goal" && post) {
    const text = str((await body(req)).text)?.trim();
    agent.set("goal", text ? { text, at: Date.now() } : null);
    return json({ ok: true });
  }

  if (route === "map/seed" && post) {
    if (!graph) throw new ApiError(400, "seed works on a repository map");
    const r = seedMap(store, graph);
    if (root) saveMapFile(store, root);
    return json({ ok: true, ...r });
  }

  if (route === "map/branch-diff" && !post) {
    // The full diff of a prototype branch's worktree, for the branch card. Only worktrees under
    // .sgx/worktrees that the session names are read.
    if (!graph) throw new ApiError(400, "branch diffs need a repository map");
    const wanted = new URL(req.url).searchParams.get("req") ?? "";
    const branch = (agent.get<{ branches?: { req: string; worktree?: string }[] }>("session")?.branches ?? []).find((x) => x.req === wanted);
    const base = `${graph.root}/.sgx/worktrees/`;
    if (!branch?.worktree || !branch.worktree.startsWith(base) || branch.worktree.slice(base.length).includes("..")) throw new ApiError(404, "no prototype branch with that request id");
    await git(branch.worktree, ["add", "-A", "-N", "."]);
    const diff = await git(branch.worktree, ["diff", "HEAD", "--no-color"]);
    return json({ req: wanted, diff: diff.stdout.slice(0, 200_000) });
  }

  if (route === "map/snapshots" && !post) {
    const rows = store.db
      .query<{ id: number; at: number; payload: string }, [string]>("SELECT id, at, payload FROM map_events WHERE scope = ? AND type = 'snapshot' ORDER BY id")
      .all(store.scope)
      .map((r) => {
        const p = JSON.parse(r.payload) as { prompt: string; nodes: number; map: string };
        return { id: r.id, at: r.at, prompt: p.prompt, nodes: p.nodes, map: JSON.parse(p.map) as unknown };
      });
    return json({ snapshots: rows });
  }

  // ---- the Claude Code mod --------------------------------------------------------------------
  if (route === "agent/claim" && post) return json({ requests: agent.claim() });

  if (route === "agent/session" && post) {
    agent.set("session", (await body(req)).session ?? null);
    agent.set("mod", { seen: Date.now() });
    return json({ ok: true });
  }

  if (route === "agent/feed" && post) {
    const b = await body(req);
    const kind = str(b.kind) as FeedKind;
    const title = str(b.title);
    if (!kind || !title) throw new ApiError(400, "needs { kind, title }");
    // An activity line that names only a file pings the deepest topic that anchors it.
    let nodeId = str(b.nodeId);
    const file = str(b.file);
    if (!nodeId && file && graph) {
      const handles = graph.stmt<{ handle: string }, [string]>("SELECT s.handle FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ?").all(file).map((r) => r.handle);
      nodeId = store.nodesForFile(file, handles).at(-1)?.id;
    }
    return json(agent.push({ kind, title, body: str(b.body), mermaid: str(b.mermaid), file, nodeId, turnId: str(b.turnId) }));
  }

  if (route === "agent/snapshot" && post) return json({ saved: snapshot(store, str((await body(req)).prompt) ?? "") });

  if (route === "agent/node" && post) {
    // Attach a write-up, a diagram or a proposed note; add nodes the side model found.
    const b = await body(req);
    if (str(b.add)) {
      const kind = str(b.kind) as NodeFields["kind"];
      const r = store.add(str(b.add)!, str(b.parent) ?? "root", {
        note: str(b.note),
        ...(kind ? { kind } : {}),
        ...(b.suggested === true ? { flags: ["suggested"] } : {}),
        ...(strs(b.files)?.length ? { files: strs(b.files)!.filter((f) => store.resolver.pathExists(f)) } : {}),
      }, { by: b.suggested === true ? "concepts" : "agent", agent: "claude-mod" });
      if (r.ok && root) saveMapFile(store, root);
      return json({ ok: r.ok, text: r.message, node: r.ok ? r.node?.id : undefined }, r.ok ? 200 : 400);
    }
    const node = str(b.node);
    if (!node) throw new ApiError(400, "needs { node } or { add }");
    const fields: NodeFields = {};
    if (str(b.doc) !== undefined) fields.doc = str(b.doc);
    if (str(b.mermaid) !== undefined) fields.mermaid = str(b.mermaid);
    if (str(b.proposedNote) !== undefined) fields.proposedNote = str(b.proposedNote);
    const r = store.update(node, fields, { by: "agent", agent: "claude-mod" });
    if (r.ok && b.focus === true) store.focus(node, { by: "agent" });
    if (r.ok && root) saveMapFile(store, root);
    return json({ ok: r.ok, text: r.message }, r.ok ? 200 : 400);
  }

  if (route === "agent/focus" && post) {
    const r = store.focus(str((await body(req)).node) ?? "", { by: "agent" });
    return json({ ok: r.ok });
  }

  return null;
}

export type MapState = ReturnType<typeof mapState>;
export type NodeDetailResponse = Awaited<ReturnType<typeof nodeDetail>> & { files: string[]; changes: { stat: { path: string; added: number; removed: number }[]; diff: string } };
