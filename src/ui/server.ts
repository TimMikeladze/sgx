import type { Server } from "bun";
import { check } from "../analysis/check.ts";
import { hotspots } from "../analysis/hotspots.ts";
import { impact, resolveTargets } from "../analysis/impact.ts";
import { DEFAULT_BUDGET } from "../context/pack.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { graphStats } from "../index/stats.ts";
import { changesSince } from "../watch/feed.ts";
import { addNote, listNotes, removeNote } from "../watch/notes.ts";
import { startWatcher, type Watcher } from "../watch/watcher.ts";
import { ApiError, context, feed, fileDetail, graphView, modules, overview, search, symbolDetail } from "./api.ts";
import { flowView } from "./flow.ts";
import index from "./web/index.html";

export const DEFAULT_PORT = 4817;
const HOST = "127.0.0.1";
const HEARTBEAT_MS = 15000;

export interface UiOptions {
  root: string;
  /** Port to try first; 0 picks a free one. Busy ports fall through to the next. Default `$PORT`, else 4817. */
  port?: number;
  /** Index before serving (default) and keep the graph current with a watcher. */
  watch?: boolean;
}

export interface UiServer {
  url: string;
  port: number;
  graph: Graph;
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

/** The JSON API over one graph handle; a thin adapter over the library functions the CLI uses. */
export function apiHandler(graph: Graph, watcher?: Watcher): (req: Request) => Promise<Response> {
  return async (req) => {
    if (!loopbackHost(req)) return json({ error: "forbidden host" }, 403);
    const url = new URL(req.url);
    const q = url.searchParams;
    const route = url.pathname.replace(/^\/api\//, "");
    try {
      if (/(^|\/)\.\.(\/|$)/.test(decodeURIComponent(url.pathname))) throw new ApiError(400, "path is outside the repository");
      if (route === "events") return sse(graph, watcher, req);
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
      if (req.method !== "GET") throw new ApiError(405, "method not allowed");
      if (route === "stats") return json(graphStats(graph));
      if (route === "overview") return json(await overview(graph));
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
      if (route.startsWith("symbol/")) return json(symbolDetail(graph, decodeURIComponent(route.slice("symbol/".length))));
      if (route === "file") return json(fileDetail(graph, q.get("path") ?? ""));
      if (route === "modules") return json(modules(graph));
      if (route === "hotspots") return json({ hotspots: hotspots(graph, num(q.get("limit"), 40, 1, 500)) });
      if (route === "context") return json(context(graph, q.get("task") ?? "", num(q.get("budget"), DEFAULT_BUDGET, 200, 64000)));
      if (route === "impact") {
        const t = resolveTargets(graph, (q.get("target") ?? "").split(",").filter(Boolean));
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

/** Server-sent events: `{epoch, changed}` on connect and after every committed epoch. */
function sse(graph: Graph, watcher: Watcher | undefined, req: Request): Response {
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
      send(`retry: 2000\ndata: ${JSON.stringify({ epoch: graph.epoch(), changed: 0 })}\n\n`);
      const unsubscribe = watcher?.feed.subscribe((e) => send(`data: ${JSON.stringify({ epoch: e.epoch, changed: e.changed })}\n\n`));
      const beat = setInterval(() => send(": keep-alive\n\n"), HEARTBEAT_MS);
      cleanup = () => {
        clearInterval(beat);
        unsubscribe?.();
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

/**
 * Start the UI: `Bun.serve` on 127.0.0.1 with the HTML import, the JSON API and SSE. Paths that try to
 * leave the repository (`..` segments) are rejected before routing.
 */
export async function startUiServer(opts: UiOptions): Promise<UiServer> {
  const graph = openGraph(opts.root);
  let watcher: Watcher | undefined;
  if (opts.watch !== false) {
    await indexRepo(graph);
    watcher = startWatcher(graph);
  }
  const api = apiHandler(graph, watcher);
  const spa = index;
  const start = opts.port ?? (Number(process.env.PORT) || DEFAULT_PORT);
  let server: Server<unknown> | undefined;
  for (let port = start, tries = 0; !server; port++, tries++) {
    try {
      server = Bun.serve({
        hostname: HOST,
        port,
        development: compiled ? false : { hmr: true, console: true },
        routes: {
          "/": spa,
          "/search": spa,
          "/graph": spa,
          "/flow": spa,
          "/symbol": spa,
          "/symbol/*": spa,
          "/file": spa,
          "/file/*": spa,
          "/modules": spa,
          "/hotspots": spa,
          "/context": spa,
          "/api/*": api,
        },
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
        await watcher?.stop();
        graph.close();
        throw err;
      }
    }
  }
  const s = server;
  return {
    url: `http://${HOST}:${s.port}`,
    port: s.port ?? 0,
    graph,
    async stop() {
      await s.stop(true);
      await watcher?.stop();
      graph.close();
    },
  };
}
