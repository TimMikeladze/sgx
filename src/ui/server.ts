import type { Server } from "bun";
import { check } from "../analysis/check.ts";
import { hotspots } from "../analysis/hotspots.ts";
import { impact, resolveTargets } from "../analysis/impact.ts";
import { DEFAULT_BUDGET } from "../context/pack.ts";
import { SGX_DIR, type Graph } from "../db/graph.ts";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitDetail, gitOverview, listAuthors, listCommits, fileOwners } from "../git/query.ts";
import { reviewPull } from "../github/review.ts";
import { listIssues, listPulls, pullsTouching, readRepo } from "../github/store.ts";
import { enrich, estimateCost } from "../semantic/enrich.ts";
import { renderWhere, where } from "../semantic/query.ts";
import { coverage, listConcepts, symbolsOfConcept } from "../semantic/store.ts";
import { ensureSynced, syncGithub } from "../github/sync.ts";
import { indexRepo } from "../index/indexer.ts";
import { graphStats } from "../index/stats.ts";
import { changesSince } from "../watch/feed.ts";
import { parseWindow, sessions as usageSessions, trace as usageTrace, usageSummary, type UsageFilter } from "../telemetry/usage.ts";
import { addNote, listNotes, removeNote } from "../watch/notes.ts";
import { startWatcher, type Watcher } from "../watch/watcher.ts";
import { federatedWhere, workspaceConcepts } from "../workspace/concepts.ts";
import { workspaceOverview } from "../workspace/federate.ts";
import { consumersOf } from "../workspace/registry.ts";
import { openScope, resolveScope, type OpenRepo, type OpenScope, type ScopeSelector } from "../workspace/scope.ts";
import { ApiError, context, feed, fileDetail, graphView, modules, overview, search, symbolDetail } from "./api.ts";
import { flowView } from "./flow.ts";
import { mapContext, mapRoute } from "./map-api.ts";
import index from "./web/index.html";

export const DEFAULT_PORT = 4817;
const HOST = "127.0.0.1";
const HEARTBEAT_MS = 15000;
const MAP_POLL_MS = 400;
/**
 * Bun closes an idle connection after 10 seconds by default, which is shorter than the SSE
 * heartbeat and far shorter than a GitHub sync of a busy repository. Both looked like the server
 * hanging up; neither was.
 */
const IDLE_TIMEOUT_S = 120;

export interface UiOptions {
  root: string;
  /** Port to try first; 0 picks a free one. Busy ports fall through to the next. Default `$PORT`, else 4817. */
  port?: number;
  /** Index before serving (default) and keep the graph current with a watcher. */
  watch?: boolean;
  /** Which repositories to serve; empty means the one at `root`. */
  scope?: ScopeSelector;
}

/** One repository the server serves, with its watcher. */
export interface ServedRepo extends OpenRepo {
  watcher?: Watcher;
}

export interface UiServer {
  url: string;
  port: number;
  /** The first repository's graph: what a single-repo UI is about. */
  graph: Graph;
  repos: ServedRepo[];
  stop(): Promise<void>;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

const num = (v: string | null, fallback: number, min: number, max: number): number => {
  const n = v === null || v === "" ? fallback : Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
};

/** Only loopback hosts may call the API: a DNS-rebinding page on another origin cannot read the graph. */
function loopbackHost(req: Request): boolean {
  const host = (req.headers.get("host") ?? "").replace(/:\d+$/, "");
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

/** Repositories the client may address, and which one answers when `?repo=` is absent. */
export interface ServerScope {
  workspace: string;
  repos: ServedRepo[];
  scope: OpenScope;
}

/** Cross-repo consumers of one repository, empty when it is not registered. */
const consumers = (scope: ServerScope, repo: ServedRepo) =>
  repo.id === null ? [] : consumersOf(scope.scope.registry, repo.id).map((l) => ({ repo: l.fromRepo, package: l.package, files: l.files }));

/**
 * The JSON API over a scope of repositories; a thin adapter over the library functions the CLI uses.
 * `?repo=<slug>` picks one, defaulting to the first.
 */
export function apiHandler(server: ServerScope): (req: Request) => Promise<Response> {
  return async (req) => {
    if (!loopbackHost(req)) return json({ error: "forbidden host" }, 403);
    const url = new URL(req.url);
    const q = url.searchParams;
    const route = url.pathname.replace(/^\/api\//, "");
    const wanted = q.get("repo");
    const repo = wanted ? server.repos.find((r) => r.slug === wanted) : server.repos[0];
    try {
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch {
        throw new ApiError(400, "the path has malformed percent-encoding");
      }
      if (/(^|\/)\.\.(\/|$)/.test(decodedPath)) throw new ApiError(400, "path is outside the repository");
      if (route === "repos") {
        return json({
          workspace: server.workspace,
          active: repo?.slug ?? null,
          repos: server.repos.map((r) => ({ slug: r.slug, name: r.name, project: r.project, root: r.root, registered: r.registered, epoch: r.graph.epoch() })),
        });
      }
      if (!repo) throw new ApiError(404, `no repository '${wanted}' is being served`);
      const graph = repo.graph;
      if (route === "events") return sse(server, repo, req);
      if (route === "map" || route.startsWith("map/") || route.startsWith("agent/")) {
        const handled = await mapRoute(route, req, mapContext(graph, server.scope, q.get("scope")), json);
        if (handled) return handled;
      }
      if (req.method === "POST" && route === "notes") {
        const body = (await req.json().catch(() => null)) as { handle?: string; text?: string; author?: string } | null;
        if (!body || typeof body.handle !== "string" || typeof body.text !== "string") throw new ApiError(400, "needs { handle, text }");
        const r = addNote(graph, body.handle, body.text, typeof body.author === "string" ? body.author : "");
        if ("none" in r) throw new ApiError(404, `no symbol matches '${body.handle}'`);
        if ("candidates" in r) throw new ApiError(409, `'${body.handle}' is ambiguous`);
        if ("empty" in r) throw new ApiError(400, "the note text is empty");
        return json(r.note, 201);
      }
      if (req.method === "DELETE" && route.startsWith("notes/")) {
        const id = Number(route.slice("notes/".length));
        if (!Number.isInteger(id) || !removeNote(graph, id)) throw new ApiError(404, "no such note");
        return json({ removed: id });
      }
      if (req.method === "POST" && route === "enrich") {
        try {
          // Bounded by default: a screen button must not start an unbounded paid pass.
          return json(await enrich(graph, { limit: num(q.get("limit"), 300, 1, 5000) }));
        } catch (err) {
          throw new ApiError(502, err instanceof Error ? err.message : "enrichment failed");
        }
      }
      if (req.method === "POST" && route === "github/sync") {
        try {
          return json(await syncGithub(graph));
        } catch (err) {
          throw new ApiError(502, err instanceof Error ? err.message : "the GitHub sync failed");
        }
      }
      if (req.method !== "GET") throw new ApiError(405, "method not allowed");
      if (route === "stats") return json(graphStats(graph));
      if (route === "overview") return json(await overview(graph));
      if (route === "workspace") return json(workspaceOverview(server.scope));
      if (route === "workspace/where") {
        return json(federatedWhere(server.scope, q.get("q") ?? "", { limit: num(q.get("limit"), 30, 1, 200) }));
      }
      if (route === "workspace/concepts") return json({ workspace: server.workspace, concepts: workspaceConcepts(server.scope) });
      if (route === "git") return json(await gitOverview(graph, { recent: num(q.get("recent"), 25, 1, 200) }));
      if (route === "git/commits") return json({ commits: listCommits(graph, { limit: num(q.get("limit"), 50, 1, 500), path: q.get("path") ?? undefined, author: q.get("author") ?? undefined }) });
      if (route === "git/authors") return json({ authors: listAuthors(graph, num(q.get("limit"), 50, 1, 500)) });
      if (route.startsWith("git/commit/")) {
        const c = commitDetail(graph, decodeURIComponent(route.slice("git/commit/".length)));
        if (!c) throw new ApiError(404, "no such commit");
        return json(c);
      }
      if (route === "git/owners") {
        const path = q.get("path") ?? "";
        if (!path) throw new ApiError(400, "needs ?path=");
        return json({ path, owners: fileOwners(graph, path) });
      }
      if (route === "github") {
        // Refreshes a cache older than 15 minutes. A failure is reported beside the cached rows
        // rather than replacing them, so the screen still shows this morning's pull requests.
        const state = q.get("state") ?? "all";
        if (!["open", "merged", "closed", "all"].includes(state)) throw new ApiError(400, "state takes open, merged, closed or all");
        const refresh = await ensureSynced(graph);
        return json({
          repo: readRepo(graph),
          pulls: listPulls(graph, { state: state as "open" | "merged" | "closed" | "all", limit: num(q.get("limit"), 50, 1, 200) }),
          issues: listIssues(graph, { state: "all", limit: num(q.get("limit"), 50, 1, 200) }),
          refresh: { skipped: refresh.skipped, error: refresh.error?.message ?? null },
        });
      }
      if (route.startsWith("github/pr/")) {
        await ensureSynced(graph);
        const number = Number(route.slice("github/pr/".length));
        if (!Number.isInteger(number)) throw new ApiError(400, "pull request number must be an integer");
        const r = reviewPull(graph, number, { depth: num(q.get("depth"), 3, 1, 6), consumers: consumers(server, repo) });
        if (!r) throw new ApiError(404, `no pull request #${number}`);
        return json(r);
      }
      if (route === "github/touching") {
        const path = q.get("path") ?? "";
        if (!path) throw new ApiError(400, "needs ?path=");
        return json({ path, pulls: readRepo(graph) === null ? [] : pullsTouching(graph, path) });
      }
      if (route === "concepts") return json({ concepts: listConcepts(graph, { used: q.get("used") !== "0" }), coverage: coverage(graph), estimate: estimateCost(graph, { limit: 300 }) });
      if (route === "concept") {
        const name = q.get("name") ?? "";
        if (!name) throw new ApiError(400, "needs ?name=");
        return json({ concept: name, symbols: symbolsOfConcept(graph, name, { limit: num(q.get("limit"), 50, 1, 500) }) });
      }
      if (route === "where") {
        const r = where(graph, q.get("q") ?? "", { limit: num(q.get("limit"), 30, 1, 200) });
        return json({ ...r, text: renderWhere(r) });
      }
      if (route === "feed") return json(feed(graph, num(q.get("limit"), 400, 1, 2000)));
      if (route === "changes") return json({ epoch: graph.epoch(), changes: changesSince(graph, num(q.get("since"), 0, 0, Number.MAX_SAFE_INTEGER), num(q.get("limit"), 500, 1, 5000)) });
      if (route === "search" || route === "find") return json(search(graph, q.get("q") ?? "", num(q.get("limit"), 50, 1, 200), q.get("kind") ?? undefined));
      if (route === "graph") {
        const rawKinds = q.get("kinds");
        return json(
          graphView(graph, {
            seed: q.get("seed") ?? undefined,
            depth: num(q.get("depth"), 2, 1, 3),
            limit: num(q.get("limit"), 180, 1, 500),
            kinds: rawKinds === null ? undefined : rawKinds.split(",").filter(Boolean),
          }),
        );
      }
      if (route === "flow") {
        const lens = q.get("lens") ?? "architecture";
        const expand = q.get("expand");
        return json(
          flowView(graph, {
            lens: lens as "architecture" | "feature",
            expand: expand === null ? undefined : expand.split(",").filter(Boolean),
            seed: q.get("seed") ?? undefined,
            depth: num(q.get("depth"), 3, 1, 6),
            limit: num(q.get("limit"), 180, 1, 500),
          }),
        );
      }
      if (route.startsWith("symbol/")) {
        const handle = decodeURIComponent(route.slice("symbol/".length)).trim();
        if (!handle) throw new ApiError(400, "needs a symbol handle: /api/symbol/<handle>");
        return json(symbolDetail(graph, handle));
      }
      if (route === "file") return json(fileDetail(graph, q.get("path") ?? ""));
      if (route === "modules") return json(modules(graph));
      if (route === "usage" || route === "usage/trace" || route === "usage/sessions") {
        const window = q.get("since");
        const span = window ? parseWindow(window) : null;
        if (window && span === null) throw new ApiError(400, "since takes 90s, 30m, 24h, 7d or 2w");
        const surface = q.get("surface");
        if (surface && surface !== "mcp" && surface !== "cli") throw new ApiError(400, "surface takes mcp or cli");
        const filter: UsageFilter = {
          ...(span === null ? {} : { since: Date.now() - span }),
          ...(q.get("session") ? { session: q.get("session")! } : {}),
          ...(q.get("tool") ? { tool: q.get("tool")! } : {}),
          ...(surface ? { surface: surface as "mcp" | "cli" } : {}),
        };
        const limit = num(q.get("limit"), 200, 1, 2000);
        if (route === "usage/trace") return json({ calls: usageTrace(graph, filter, limit) });
        if (route === "usage/sessions") return json({ sessions: usageSessions(graph, filter, limit) });
        return json(usageSummary(graph, filter, { traceLimit: limit }));
      }
      if (route === "hotspots") return json({ hotspots: hotspots(graph, num(q.get("limit"), 40, 1, 500)) });
      if (route === "context") return json(context(graph, q.get("task") ?? "", num(q.get("budget"), DEFAULT_BUDGET, 200, 64000)));
      if (route === "impact") {
        const targets = (q.get("target") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
        if (targets.length === 0) throw new ApiError(400, "needs ?target=<symbol or file>[,...]");
        const t = resolveTargets(graph, targets);
        if ("error" in t) throw new ApiError(404, t.error);
        return json(impact(graph, t.symbols, num(q.get("depth"), 3, 1, 6)));
      }
      if (route === "check") return json(await check(graph, { mode: q.get("mode") === "all" ? "all" : "diff" }));
      if (route === "notes") return json({ notes: listNotes(graph, q.get("handle") ?? undefined) });
      throw new ApiError(404, `no such endpoint: /api/${route}`);
    } catch (err) {
      if (err instanceof ApiError) return json({ error: err.message }, err.status);
      console.error("sgx ui:", err);
      return json({ error: "internal error" }, 500);
    }
  };
}

/** Server-sent events: `{repo, epoch, changed}` on connect and after every committed epoch. */
function sse(server: ServerScope, repo: ServedRepo, req: Request): Response {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };
      send(`retry: 2000\ndata: ${JSON.stringify({ repo: repo.slug, epoch: repo.graph.epoch(), changed: 0 })}\n\n`);
      // Every repository's epochs stream on one connection; the client keeps the one it is showing.
      const unsubscribes = server.repos.map((r) => r.watcher?.feed.subscribe((e) => send(`data: ${JSON.stringify({ repo: r.slug, epoch: e.epoch, changed: e.changed })}\n\n`)));
      const beat = setInterval(() => send(": keep-alive\n\n"), HEARTBEAT_MS);
      // The map and the agent's state change in other processes (the MCP server, hooks, the mod):
      // poll a cheap fingerprint and name the event \`map\`, so pages that only follow epochs ignore it.
      const which = new URL(req.url).searchParams.get("scope");
      let version = "";
      const poll = setInterval(() => {
        try {
          const v = mapContext(repo.graph, server.scope, which).agent.version();
          if (v !== version) {
            if (version !== "") send(`event: map\ndata: ${JSON.stringify({ repo: repo.slug, version: v })}\n\n`);
            version = v;
          }
        } catch {}
      }, MAP_POLL_MS);
      cleanup = () => {
        clearInterval(beat);
        clearInterval(poll);
        for (const off of unsubscribes) off?.();
        try {
          controller.close();
        } catch {}
      };
      req.signal.addEventListener("abort", cleanup);
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" } });
}

/** Whether this process is the compiled binary (assets embedded) rather than `bun run` from source. */
const compiled = import.meta.path.startsWith("/$bunfs") || import.meta.path.startsWith("B:/~BUN");

const SPA_ROUTES = ["/", "/map", "/search", "/graph", "/flow", "/symbol", "/symbol/*", "/file", "/file/*", "/modules", "/hotspots", "/usage", "/context", "/workspace", "/git", "/github", "/github/*", "/concepts"];

/**
 * Start the UI: `Bun.serve` on 127.0.0.1 with the HTML import, the JSON API and SSE. Paths that try to
 * leave the repository (`..` segments) are rejected before routing.
 */
export async function startUiServer(opts: UiOptions): Promise<UiServer> {
  const scope = openScope(resolveScope(opts.root, opts.scope ?? {}));
  const repos: ServedRepo[] = scope.repos.map((r) => ({ ...r }));
  if (repos.length === 0) {
    scope.close();
    throw new Error("sgx ui: no repository to serve");
  }
  if (opts.watch !== false) {
    for (const repo of repos) {
      await indexRepo(repo.graph);
      repo.watcher = startWatcher(repo.graph);
    }
  }
  const stopAll = async () => {
    for (const repo of repos) await repo.watcher?.stop();
    scope.close();
  };
  const api = apiHandler({ workspace: scope.workspace, repos, scope });
  const spa = index;
  const start = opts.port ?? (Number(process.env.PORT) || DEFAULT_PORT);
  let server: Server<unknown> | undefined;
  for (let port = start, tries = 0; !server; port++, tries++) {
    try {
      server = Bun.serve({
        hostname: HOST,
        port,
        idleTimeout: IDLE_TIMEOUT_S,
        // HMR is opt-in (SGX_HMR=1, `bun run dev`): Bun 1.4's HMR bundle of @tanstack/router-core
        // throws on load ("reading 'replaceRouteChunk'") and leaves every screen blank.
        development: compiled ? false : { hmr: process.env.SGX_HMR === "1", console: true },
        routes: { ...Object.fromEntries(SPA_ROUTES.map((r) => [r, spa])), "/api/*": api },
        fetch(req) {
          const raw = req.url.slice(req.url.indexOf("//") + 2);
          const path = raw.slice(raw.indexOf("/"));
          let decoded = path;
          try {
            decoded = decodeURIComponent(path);
          } catch {}
          if (/(^|[/\\])\.\.([/\\]|$)/.test(decoded) || decoded.includes("\0")) return json({ error: "path is outside the repository" }, 400);
          return json({ error: "not found" }, 404);
        },
      });
    } catch (err) {
      const busy = (err as { code?: string }).code === "EADDRINUSE";
      if (!busy || start === 0 || tries >= 20) {
        await stopAll();
        throw err;
      }
    }
  }
  const s = server;
  // The Claude Code mod finds the server through this file (docs/companion.md §8).
  const uiFile = join(repos[0]!.root, SGX_DIR, "ui.json");
  try {
    writeFileSync(uiFile, JSON.stringify({ url: `http://${HOST}:${s.port}`, pid: process.pid, root: repos[0]!.root }));
  } catch {}
  const dropUiFile = () => {
    try {
      if (JSON.parse(readFileSync(uiFile, "utf8")).pid === process.pid) unlinkSync(uiFile);
    } catch {}
  };
  process.once("exit", dropUiFile);
  return {
    url: `http://${HOST}:${s.port}`,
    port: s.port ?? 0,
    graph: repos[0]!.graph,
    repos,
    async stop() {
      dropUiFile();
      await s.stop(true);
      await stopAll();
    },
  };
}
