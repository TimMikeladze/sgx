/**
 * The v2 MCP server (docs/v2/design.md, "Agent contract"): five tools for hosts that call tools
 * rather than run shell commands. None is marked always-loaded, so a host that defers MCP tools pays
 * for their schemas only when the agent goes looking; the hooks, not these tools, carry the briefs.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import pkg from "../../package.json" with { type: "json" };
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { startWatcher } from "../watch/watcher.ts";
import { linkCommits } from "./commit-links.ts";
import { buildAtlas } from "./areas.ts";
import { ask, renderAnswer } from "./ask.ts";
import { briefPaths, renderBrief } from "./brief.ts";
import { repoPath } from "./paths.ts";
import { GraphView, renderNeighbourhood } from "./graph.ts";
import { KINDS, readNotes, writeNote, writeNotesIndex, type NoteKind } from "./notes.ts";
import { buildReview, renderReview } from "./review.ts";
import { readReviews } from "./reviews.ts";
import { readSessions } from "./sessions.ts";
import { relayPerson, startRelaySync } from "./relay.ts";

export const INSTRUCTIONS = `sgx keeps this project's decisions, rules, gotchas and concepts, its git history, saved reviews and past agent sessions. Use ask for "how does X work", "where is X" and "why is X like this"; graph for everything connected to a file, symbol, commit or person; review before you say you are done, to see callers, tests not yet run and notes the change touches; note to record a decision, rule or gotcha the next agent needs. Leave decisions marked as questions to a person.`;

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

export function createV2Server(graph: Graph): McpServer {
  const root = graph.root;
  const server = new McpServer({ name: "sgx", version: pkg.version }, { instructions: INSTRUCTIONS });
  const ctx = () => {
    const notes = readNotes(root, graph);
    const sessions = readSessions(root);
    return { notes, sessions, atlas: buildAtlas(graph, notes, sessions), reviews: readReviews(root) };
  };
  const guard = async (fn: () => Promise<string> | string): Promise<Text> => {
    try {
      return text(await fn());
    } catch (e) {
      return text(`error: ${(e as Error).message}`, true);
    }
  };

  server.registerTool(
    "ask",
    {
      description: "Answer how/where/why questions about this project from its notes, the map of its areas, the code, git history and saved reviews, and earlier agent sessions. Each part says where it came from.",
      inputSchema: { question: z.string().min(1).describe("The question, in words") },
    },
    ({ question }) =>
      guard(() => {
        const c = ctx();
        return renderAnswer(ask(graph, c.atlas, c.notes, c.sessions, question, c.reviews));
      }),
  );

  server.registerTool(
    "graph",
    {
      description: "Everything connected to one node: a file, path#symbol, area, commit sha, person, note slug, session or review. Returns its code relations, notes, commits, people, reviews and agent sessions.",
      inputSchema: { node: z.string().min(1).describe("A path, path#symbol, sha, area like src/index, note slug, or text to search") },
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

  server.registerTool(
    "brief",
    {
      description: "What to know before changing these files: notes anchored to them, owners, callers outside the file, tests that reach them, recent agent sessions.",
      inputSchema: { paths: z.array(z.string()).min(1).describe("Repository-relative file paths") },
    },
    ({ paths }) =>
      guard(() => {
        const c = ctx();
        const outside = paths.filter((p) => repoPath(root, p) === null);
        if (outside.length) throw new Error(`outside the repository: ${outside.join(", ")}`);
        return renderBrief(briefPaths(graph, c.notes, c.sessions, paths.map((p) => repoPath(root, p)!)));
      }),
  );

  server.registerTool(
    "review",
    {
      description: "The current change against its base (merge-base with the default branch, else HEAD): callers it reaches, tests passed, failed or not run after the last edit, and notes it touches.",
      inputSchema: { base: z.string().optional().describe("A ref to compare against instead of the default") },
    },
    ({ base }) =>
      guard(async () => {
        const c = ctx();
        return renderReview(await buildReview(graph, c.notes, c.sessions, base ? { base } : {}));
      }),
  );

  server.registerTool(
    "note",
    {
      description: "Record knowledge the next agent or person needs and can't read off the code: a decision, a rule that must stay true, a gotcha, a concept, or a question for a person. Saved as a proposed Markdown note in .sgx/notes.",
      inputSchema: {
        kind: z.enum(KINDS).describe("decision | rule | gotcha | concept | question"),
        title: z.string().min(1).describe("One sentence"),
        body: z.string().default("").describe("Why, and what someone changing this code must know"),
        anchors: z.array(z.string()).default([]).describe("path#symbol or path entries the note is about"),
      },
    },
    ({ kind, title, body, anchors }) =>
      guard(() => {
        const { note, unknown } = writeNote(root, graph, { kind: kind as NoteKind, title, body, anchors, by: clientAuthor(server) });
        return `wrote ${note.file} (${note.kind}, proposed)${unknown.length ? `\nnot in the index, kept unpinned: ${unknown.join(", ")}` : ""}`;
      }),
  );
  return server;
}

export async function serveV2Mcp(root: string): Promise<void> {
  const graph = openGraph(root);
  if (graph.epoch() === 0) await indexRepo(graph);
  // A commit lands as a full index pass (the watcher follows HEAD); link its hunks to symbols then.
  const watcher = startWatcher(graph, { debounceMs: 300, onIndexed: () => void linkCommits(graph).catch(() => {}) });
  void linkCommits(graph).catch(() => {});
  writeNotesIndex(root);
  // While an agent has this server open, its sessions reach the relay and teammates' come back.
  const stopRelay = startRelaySync(graph, () => readSessions(root), () => relayPerson(root));
  const server = createV2Server(graph);
  await server.connect(new StdioServerTransport());
  await new Promise<void>((resolve) => {
    process.stdin.on("close", resolve);
    process.stdin.on("end", resolve);
  });
  stopRelay();
  await watcher.stop();
  graph.close();
}
