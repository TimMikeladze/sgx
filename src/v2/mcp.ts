/** The local MCP server. Hosts share one tool set unless a project or user configured a subset. */
import { MAX_BUDGET, MAX_TARGETS, readBatch, renderBatch } from "./read.ts";
import { explore, renderFeature } from "./feature.ts";
import { renderTrace, trace } from "./trace.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { offeredTools } from "./tools.ts";
export { configuredTools, MCP_TOOLS, offeredTools } from "./tools.ts";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import pkg from "../../package.json" with { type: "json" };
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { SEED_PENDING, seedIndex } from "../index/seed.ts";
import { startIndexWorker } from "../index/worker-host.ts";
import { olderSgxNotice } from "./older.ts";
import { startWatcher } from "../watch/watcher.ts";
import { linkCommits } from "./commit-links.ts";
import { buildAtlas } from "./areas.ts";
import { ask, renderAnswer } from "./ask.ts";
import { find, renderFind } from "./find.ts";
import { embedIndex } from "../search/vectors.ts";
import { briefPaths, renderBrief } from "./brief.ts";
import { repoPath } from "./paths.ts";
import { GraphView, renderNeighbourhood } from "./graph.ts";
import { KINDS, readNotes, writeNote, writeNotesIndex, type NoteKind } from "./notes.ts";
import { buildReview, renderReview } from "./review.ts";
import { readReviews } from "./reviews.ts";
import { readSessions } from "./sessions.ts";
import { relayPerson, startRelaySync } from "./relay.ts";

/** One sentence of server instructions, naming only the tools offered. */
export function instructions(tools: Set<string>): string {
  const parts = [
    tools.has("explore") && "start feature investigations with explore before broad searches",
    tools.has("read") && "batch exact files, ranges and symbols with read before separate shell reads",
    tools.has("ask") && "ask for project decisions, docs, past agent sessions and any name or feature you can't place in the code",
    tools.has("find") && "find code by behavior",
    tools.has("trace") && "trace execution or check impact",
  ].filter(Boolean);
  return parts.length ? `sgx: use these before grep, find or cat on this repo; ${parts.join("; ")}.` : "";
}

type Text = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (t: string, isError = false): Text => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

/** Who an MCP note is from: the client's name and, when the host exports one, its session id. */
export function noteAuthor(name = "agent", session = ""): string {
  const day = new Date().toISOString().slice(0, 10);
  const agent = /claude/i.test(name) ? "claude" : /codex/i.test(name) ? "codex" : name;
  return `${agent}${session ? ` ${session.slice(0, 8)}` : ""} ${day}`;
}

function clientAuthor(server: McpServer, env: Record<string, string | undefined> = process.env): string {
  return noteAuthor(server.server.getClientVersion()?.name, env.CLAUDE_CODE_SESSION_ID ?? env.CODEX_THREAD_ID ?? "");
}

/** Added to every answer while the index is a sibling's copy whose first pass here hasn't finished. */
export const CATCHING_UP = "note: this checkout's index is still a copy of a sibling worktree's while its first index pass runs; paths and lines may be the sibling's.";

/**
 * `ready`: every tool call waits for it (the first index pass of a checkout with no index).
 * `notice`: a line added to every answer while it returns one.
 */
export function createV2Server(graph: Graph, opts: { tools?: readonly string[]; ready?: Promise<unknown>; notice?: () => string; author?: () => string } = {}): McpServer {
  const offered = new Set<string>(opts.tools ?? offeredTools(graph.root));
  const root = graph.root;
  const server = new McpServer({ name: "sgx", version: pkg.version }, { instructions: instructions(offered) });
  const ctx = () => {
    const notes = readNotes(root, graph);
    const sessions = readSessions(root);
    return { notes, sessions, atlas: buildAtlas(graph, notes, sessions), reviews: readReviews(root) };
  };
  const guard = async (fn: () => Promise<string> | string): Promise<Text> => {
    try {
      await opts.ready;
      const out = await fn();
      const notice = opts.notice?.() ?? "";
      return text(notice ? `${out}\n\n${notice}` : out);
    } catch (e) {
      return text(`error: ${(e as Error).message}`, true);
    }
  };

  // Loaded with the tool list, so the agent can call them without a ToolSearch turn first.
  const always = { "anthropic/alwaysLoad": true };

  const budget = z.number().int().min(500).max(MAX_BUDGET).optional();
  if (offered.has("explore")) server.registerTool(
    "explore",
    {
      description: "Start here for an unfamiliar feature. Get entry points, source, shared dependencies, tests and notes in one call. Budget in characters.",
      inputSchema: { query: z.string().trim().min(1), budget },
      _meta: always,
      annotations: { readOnlyHint: true },
    },
    ({ query, budget }) => guard(async () => {
      const v = await embedIndex(graph, { maxStale: 100, view: true }).catch(() => null);
      return renderFeature(await explore(graph, query, { budget, notes: readNotes(root, graph), embedder: v?.embedder ?? null }));
    }),
  );

  if (offered.has("read")) server.registerTool(
    "read",
    {
      description: "Read exact indexed source and dependencies. Batch paths, path#symbol, path:start-end or @handles in targets. Follow Continue with to resume. Budget in characters.",
      inputSchema: { targets: z.array(z.string().min(1)).min(1).max(MAX_TARGETS), budget },
      _meta: always,
      annotations: { readOnlyHint: true },
    },
    ({ targets, budget }) => guard(() => {
      const result = readBatch(graph, targets, budget);
      if (!result.readings.length) throw new Error(renderBatch(result));
      return renderBatch(result);
    }),
  );

  if (offered.has("find")) server.registerTool(
    "find",
    {
      description: "Where is the code that does X, when you don't know its name: top symbols with path:line, signature, the matching body lines, callers and notes. Use instead of guessing grep patterns.",
      inputSchema: { query: z.string().min(1) },
      _meta: always,
    },
    ({ query }) =>
      guard(async () => {
        // Embeds what changed since the last pass, but never a whole unembedded checkout inside a call.
        const v = await embedIndex(graph, { maxStale: 100, view: true }).catch(() => null);
        return renderFind(await find(graph, query, { notes: readNotes(root, graph), embedder: v?.embedder ?? null }));
      }),
  );

  if (offered.has("ask")) server.registerTool(
    "ask",
    {
      description: "Why or how questions: notes, commits, reviews and past agent sessions, each with its source.",
      inputSchema: { question: z.string().min(1) },
      _meta: always,
    },
    ({ question }) =>
      guard(async () => {
        const c = ctx();
        return renderAnswer(await ask(graph, c.atlas, c.notes, c.sessions, question, c.reviews));
      }),
  );

  if (offered.has("graph")) server.registerTool(
    "graph",
    {
      description: "Everything linked to a path, path#symbol, commit sha, area or person: callers, imports, tests, commits, notes.",
      inputSchema: { node: z.string().min(1) },
      _meta: always,
    },
    ({ node }) =>
      guard(() => {
        const c = ctx();
        const view = new GraphView({ graph, ...c });
        const id = view.resolve(node);
        const hood = id ? view.neighbourhood(id) : null;
        if (!hood) throw new Error(`nothing in the graph matches "${node}"`);
        return renderNeighbourhood(hood);
      }),
  );

  if (offered.has("brief")) server.registerTool(
    "brief",
    {
      description: "Files' notes, owners, callers outside them and tests that reach them. An edit already gets the file's notes from the hook.",
      inputSchema: { paths: z.array(z.string()).min(1) },
      _meta: always,
    },
    ({ paths }) =>
      guard(() => {
        const c = ctx();
        const outside = paths.filter((p) => repoPath(root, p) === null);
        if (outside.length) throw new Error(`outside the repository: ${outside.join(", ")}`);
        return renderBrief(briefPaths(graph, c.notes, c.sessions, paths.map((p) => repoPath(root, p)!)));
      }),
  );

  if (offered.has("trace")) server.registerTool(
    "trace",
    {
      description: "Follow calls, jobs, events and database links from a symbol or question. Set reverse for impact. Verify inferred steps.",
      inputSchema: { query: z.string().min(1), reverse: z.boolean().optional(), depth: z.number().int().min(1).max(10).optional() },
      _meta: always,
    },
    ({ query, reverse, depth }) => guard(async () => renderTrace(await trace(graph, query, { reverse, depth }))),
  );

  if (offered.has("review")) server.registerTool(
    "review",
    {
      description: "What the uncommitted change reaches: callers outside it, tests not run since the last edit, notes it touches.",
      inputSchema: { base: z.string().optional() },
      _meta: always,
    },
    ({ base }) =>
      guard(async () => {
        const c = ctx();
        return renderReview(await buildReview(graph, c.notes, c.sessions, base ? { base } : {}));
      }),
  );

  if (offered.has("note")) server.registerTool(
    "note",
    {
      description: `Record what the code doesn't show. kind: ${KINDS.join(", ")}. anchors: path or path#symbol.`,
      inputSchema: {
        kind: z.string(),
        title: z.string().min(1),
        body: z.string().default(""),
        anchors: z.array(z.string()).default([]),
      },
      _meta: always,
    },
    ({ kind, title, body, anchors }) =>
      guard(() => {
        if (!KINDS.includes(kind as NoteKind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
        const { note, unknown } = writeNote(root, graph, { kind: kind as NoteKind, title, body, anchors, by: opts.author?.() ?? clientAuthor(server) });
        return `wrote ${note.file} (${note.kind}, proposed)${unknown.length ? `\nnot in the index, kept unpinned: ${unknown.join(", ")}` : ""}`;
      }),
  );
  return server;
}

/** The server for a repository outside the enabled list (docs/v2/enabled-projects.md): no tools, no index. */
export function idleServer(): Server {
  // Tools declared and listed as empty, so a client that asks gets [] rather than "method not found".
  const server = new Server({ name: "sgx", version: pkg.version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  return server;
}

/**
 * Answer one MCP-over-HTTP request with a server made for it (docs/v2/shared-mcp.md). Stateless:
 * no SDK session, so a restarted daemon has nothing a client could be holding.
 */
export async function answerMcp(req: Request, server: McpServer | Server): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    void server.close().catch(() => {});
  }
}

export async function serveIdleMcp(): Promise<void> {
  const server = idleServer();
  await server.connect(new StdioServerTransport());
  await new Promise<void>((resolve) => {
    process.stdin.on("close", resolve);
    process.stdin.on("end", resolve);
  });
}

export async function serveV2Mcp(root: string, transport: Transport = new StdioServerTransport(), until?: Promise<void>): Promise<void> {
  // A new worktree's index starts as a copy of a sibling's; the first pass then parses what differs.
  const graph = openGraph(root, { seed: seedIndex });
  // Index passes run on a worker, so tool calls are answered while one runs (docs/v2/responsive-find.md).
  const worker = startIndexWorker(graph);
  // Answer initialize first and index after: a fresh clone's first pass can outlast the client's
  // startup timeout. Tool calls wait for it only when there is nothing to answer from yet; a seeded
  // copy answers at once and says so.
  const seeded = graph.epoch() > 0;
  let refreshError = "";
  const ready = new Promise((r) => setImmediate(r)).then(() => indexRepo(graph)).catch(() => {
    refreshError = "SGX could not refresh the index. Run sgx doctor before relying on these results.";
  });
  const server = createV2Server(graph, {
    ready: seeded ? undefined : ready,
    notice: () => [refreshError, graph.getMeta(SEED_PENDING) === "1" ? CATCHING_UP : "", olderSgxNotice(graph)].filter(Boolean).join("\n"),
  });
  await server.connect(transport);
  const closed = until ?? new Promise<void>((resolve) => {
    process.stdin.on("close", resolve);
    process.stdin.on("end", resolve);
  });
  // Start watching before the first pass completes, so edits during startup are observed.
  // A commit lands as a full index pass (the watcher follows HEAD); link its hunks to symbols then.
  // Vectors follow the index in the background; the first start fetches the model. A `find` call embeds
  // at most 100 changed symbols itself, so an edit made since the last pass is still found by meaning.
  let embedding: Promise<unknown> | null = null;
  const embed = (): void => {
    if (!embedding) embedding = embedIndex(graph, { download: true, view: true }).catch(() => null).finally(() => (embedding = null));
  };
  const watcher = startWatcher(graph, {
    debounceMs: 300,
    reconcileMs: 300_000,
    onReconciled: () => { refreshError = ""; },
    onIndexed: () => {
      void linkCommits(graph).catch(() => {});
      embed();
    },
  });
  await ready;
  void linkCommits(graph).catch(() => {});
  embed();
  writeNotesIndex(root);
  // While an agent has this server open, its sessions reach the relay and teammates' come back.
  const stopRelay = startRelaySync(graph, () => readSessions(root), () => relayPerson(root));
  await closed;
  stopRelay();
  await watcher.stop();
  await worker.stop();
  graph.close();
}
