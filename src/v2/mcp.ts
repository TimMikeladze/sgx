/**
 * The v2 MCP server (docs/v2/design.md, "Agent contract"; docs/v2/agent-speed.md): up to six tools,
 * each marked always-loaded with a one-line description. Claude Code defers MCP tools behind
 * ToolSearch otherwise, which costs about 600 input tokens on every turn and a turn before the first
 * sgx call; Claude Code's default two tools cost 334. The hooks, not these tools, carry the briefs.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { InitializeRequestSchema, ListToolsRequestSchema, type InitializeResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import pkg from "../../package.json" with { type: "json" };
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { needsFullPass, SEED_PENDING, seedIndex } from "../index/seed.ts";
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
  // Naming review here made agents call it after every edit, a turn each, with nothing to show for it on routine work.
  const parts = [tools.has("find") && "use find instead of grep to locate code by what it does", tools.has("ask") && "ask for why"].filter(Boolean);
  return parts.length ? `sgx: ${parts.join("; ")}.` : "";
}

type Text = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (t: string, isError = false): Text => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

/** Who an MCP note is from: the connected client and, when the host exports one, its session id. */
function clientAuthor(server: McpServer, env: Record<string, string | undefined> = process.env): string {
  const day = new Date().toISOString().slice(0, 10);
  const name = server.server.getClientVersion()?.name ?? "agent";
  const agent = /claude/i.test(name) ? "claude" : /codex/i.test(name) ? "codex" : name;
  const session = env.CLAUDE_CODE_SESSION_ID ?? env.CODEX_THREAD_ID ?? "";
  return `${agent}${session ? ` ${session.slice(0, 8)}` : ""} ${day}`;
}

export const MCP_TOOLS = ["find", "ask", "graph", "brief", "review", "note"] as const;

/** The tools `"mcpTools"` in sgx.json, or `SGX_MCP_TOOLS` (comma-separated), lists; null when neither does. */
export function configuredTools(root: string, env: Record<string, string | undefined> = process.env): string[] | null {
  const valid = (list: unknown): string[] | null => (Array.isArray(list) ? list.filter((t): t is string => (MCP_TOOLS as readonly string[]).includes(t)) : null);
  if (env.SGX_MCP_TOOLS) return valid(env.SGX_MCP_TOOLS.split(",").map((t) => t.trim())) ?? [];
  try {
    return valid(JSON.parse(readFileSync(join(root, "sgx.json"), "utf8"))?.mcpTools);
  } catch {
    // no sgx.json, or not JSON: the default
    return null;
  }
}

/**
 * The tools `sgx mcp` offers a client. Each costs 110 to 230 input tokens on every turn of every
 * session (docs/v2/agent-speed.md), so Claude Code gets what pays for itself: `find` and `review`,
 * plus `ask` and `note` once the repository keeps notes. Codex gets the same without `find`: it
 * checked every `find` answer with rg and sed, and its PreToolUse hook on Bash already brings the
 * matches to that rg call. Any other host has no sgx hooks and its instructions name `brief` and
 * `graph`, so it gets every tool. {@link configuredTools} overrides all of this.
 */
export function offeredTools(root: string, env: Record<string, string | undefined> = process.env, client = ""): string[] {
  const configured = configuredTools(root, env);
  if (configured) return configured;
  if (!/claude|codex/i.test(client)) return [...MCP_TOOLS];
  const notes = readNotes(root).some((n) => n.source === "note" && n.status !== "retired");
  return [...(/codex/i.test(client) ? [] : ["find"]), "review", ...(notes ? ["ask", "note"] : [])];
}

/** Added to every answer while the index is a sibling's copy whose first pass here hasn't finished. */
export const CATCHING_UP = "note: this checkout's index is still a copy of a sibling worktree's while its first index pass runs; paths and lines may be the sibling's.";

/**
 * `ready`: every tool call waits for it (the first index pass of a checkout with no index).
 * `notice`: a line added to every answer while it returns one.
 */
export function createV2Server(graph: Graph, opts: { tools?: readonly string[]; ready?: Promise<unknown>; notice?: () => string } = {}): McpServer {
  // Every tool is registered; initialize narrows them to the client's set (offeredTools).
  const offered = new Set<string>(opts.tools ?? configuredTools(graph.root) ?? MCP_TOOLS);
  const registered = new Map<string, { remove(): void }>();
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

  if (offered.has("find")) registered.set("find", server.registerTool(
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
  ));

  if (offered.has("ask")) registered.set("ask", server.registerTool(
    "ask",
    {
      description: "Why or how questions: notes, commits, reviews and past agent sessions, each with its source.",
      inputSchema: { question: z.string().min(1) },
      _meta: always,
    },
    ({ question }) =>
      guard(() => {
        const c = ctx();
        return renderAnswer(ask(graph, c.atlas, c.notes, c.sessions, question, c.reviews));
      }),
  ));

  if (offered.has("graph")) registered.set("graph", server.registerTool(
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
  ));

  if (offered.has("brief")) registered.set("brief", server.registerTool(
    "brief",
    {
      description: "Before editing files: their notes, owners, callers outside them and tests that reach them.",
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
  ));

  if (offered.has("review")) registered.set("review", server.registerTool(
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
  ));

  if (offered.has("note")) registered.set("note", server.registerTool(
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
        const { note, unknown } = writeNote(root, graph, { kind: kind as NoteKind, title, body, anchors, by: clientAuthor(server) });
        return `wrote ${note.file} (${note.kind}, proposed)${unknown.length ? `\nnot in the index, kept unpinned: ${unknown.join(", ")}` : ""}`;
      }),
  ));
  // The client is known only at initialize, and the instructions go out in that answer, so this wraps
  // the SDK's own handler; v2.test.ts fails if the SDK stops reading these fields.
  const sdk = server.server as unknown as { _instructions?: string; _oninitialize(request: unknown): Promise<InitializeResult> };
  server.server.setRequestHandler(InitializeRequestSchema, async (request) => {
    if (!opts.tools) {
      const want = new Set(offeredTools(root, process.env, request.params.clientInfo?.name ?? ""));
      // No tools/list_changed before the client has its initialize answer.
      const notify = server.sendToolListChanged;
      server.sendToolListChanged = () => {};
      for (const [name, tool] of registered) {
        if (want.has(name)) continue;
        tool.remove();
        offered.delete(name);
      }
      server.sendToolListChanged = notify;
      sdk._instructions = instructions(offered) || undefined;
    }
    return sdk._oninitialize(request);
  });
  return server;
}

/** The server for a repository outside the enabled list (docs/v2/enabled-projects.md): no tools, no index. */
export async function serveIdleMcp(): Promise<void> {
  // Tools declared and listed as empty, so a client that asks gets [] rather than "method not found".
  const server = new Server({ name: "sgx", version: pkg.version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  await server.connect(new StdioServerTransport());
  await new Promise<void>((resolve) => {
    process.stdin.on("close", resolve);
    process.stdin.on("end", resolve);
  });
}

export async function serveV2Mcp(root: string): Promise<void> {
  // A new worktree's index starts as a copy of a sibling's; the first pass then parses what differs.
  const graph = openGraph(root, { seed: seedIndex });
  // Index passes run on a worker, so tool calls are answered while one runs (docs/v2/responsive-find.md).
  const worker = startIndexWorker(graph);
  // Answer initialize first and index after: a fresh clone's first pass can outlast the client's
  // startup timeout. Tool calls wait for it only when there is nothing to answer from yet; a seeded
  // copy answers at once and says so.
  const seeded = graph.epoch() > 0;
  const ready = new Promise((r) => setImmediate(r)).then(() => (needsFullPass(graph) ? indexRepo(graph) : null)).catch(() => null);
  const server = createV2Server(graph, {
    ready: seeded ? undefined : ready,
    notice: () => [graph.getMeta(SEED_PENDING) === "1" ? CATCHING_UP : "", olderSgxNotice(graph)].filter(Boolean).join("\n"),
  });
  await server.connect(new StdioServerTransport());
  const closed = new Promise<void>((resolve) => {
    process.stdin.on("close", resolve);
    process.stdin.on("end", resolve);
  });
  await ready;
  // A commit lands as a full index pass (the watcher follows HEAD); link its hunks to symbols then.
  // Vectors follow the index in the background; the first start fetches the model. A `find` call embeds
  // at most 100 changed symbols itself, so an edit made since the last pass is still found by meaning.
  let embedding: Promise<unknown> | null = null;
  const embed = (): void => {
    if (!embedding) embedding = embedIndex(graph, { download: true, view: true }).catch(() => null).finally(() => (embedding = null));
  };
  const watcher = startWatcher(graph, {
    debounceMs: 300,
    onIndexed: () => {
      void linkCommits(graph).catch(() => {});
      embed();
    },
  });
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
