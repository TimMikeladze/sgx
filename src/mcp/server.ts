import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import pkg from "../../package.json" with { type: "json" };
import type { Command } from "../cli.ts";
import { estimateTokens, fmtInt } from "../render/tokens.ts";
import { AGENT_HIDDEN, ALWAYS_LOADED, INSTRUCTIONS, isCodingAgent } from "./instructions.ts";
import { readGuidance } from "../improve/guidance.ts";
import { McpSession } from "./session.ts";
import { TOOLS } from "./tools.ts";
import { editEnabled } from "../watch/edit.ts";
import { recover } from "./recover.ts";
import { remoteNotice } from "../sources/store.ts";

const VERSION: string = pkg.version;

/** An MCP server with the registered tools bound to `session`. Legacy text responses end with `· epoch N` (docs/spec.md §8). */
export function createMcpServer(session: McpSession): McpServer {
  // What this repository learned about how agents work around it (docs/improve.md); absent until
  // `sgx improve --apply` has run, and then paid for once per session like the rest of the routing.
  const learned = readGuidance(session.root);
  const instructions = learned ? `${INSTRUCTIONS}\n\n${learned}` : INSTRUCTIONS;
  const server = new McpServer({ name: "sgx", version: VERSION }, { instructions });
  for (const t of TOOLS) {
    if (t.name === "edit" && !editEnabled()) continue;
    // Claude Code defers MCP tools unless the server marks them, and an agent that starts without
    // the tools loaded greps instead. The mark works for every install, wired or not.
    const _meta = ALWAYS_LOADED.includes(t.name) ? { "anthropic/alwaysLoad": true } : undefined;
    server.registerTool(t.name, { description: t.description, inputSchema: t.shape, ...(_meta ? { _meta } : {}) }, async (args: unknown) => {
      // This handler is the one place every agent call passes through, so it is where usage is
      // recorded (docs/telemetry.md). Recording never changes what the client receives.
      const started = performance.now();
      const before = session.graphIfOpen();
      const savedBefore = before ? session.usage.savedSoFar(before) : null;
      const client = server.server.getClientVersion();
      if (client?.name) session.usage.setClient(client.name, String(client.version ?? ""));
      // `out` is what the client received, footer and all: that is what the call cost its context.
      // `error` is the tool's own first line, without the footer, so the trace reads as one message.
      const done = (text: string, ok: boolean, error = "", repair = "") => {
        const graph = session.graphIfOpen();
        session.usage.record(graph, {
          tool: t.name,
          args,
          ms: performance.now() - started,
          outcome: ok ? "ok" : repair ? "recovered" : "error",
          out: text,
          // A recovered call keeps the error it started from: that is what says which repair earns its keep.
          ...(ok && !repair ? {} : { error: error.split("\n")[0] ?? "" }),
          savedBytes: graph && savedBefore !== null ? session.usage.savedSoFar(graph) - savedBefore : 0,
        });
      };
      try {
        const raw = await t.run(session, args as never);
        // Auto mode: a failure sgx can turn into an answer becomes one (docs/routing.md).
        const { output: out, repair } = await recover(session, raw);
        if (out.structuredContent) {
          const text = JSON.stringify(out.structuredContent);
          done(text, true);
          return { structuredContent: out.structuredContent, content: [{ type: "text" as const, text }] };
        }
        const { graph } = await session.ready();
        // Mirrored remote content is announced before it is read, every time it appears.
        const notice = remoteNotice(out.text);
        const text = `${notice ? `${notice}\n\n` : ""}${out.text}\n· epoch ${graph.epoch()}`;
        done(text, out.isError !== true, repair ? raw.text : out.text, repair ?? "");
        return { content: [{ type: "text" as const, text }], ...(out.isError ? { isError: true } : {}) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const text = `error: ${message}`;
        done(text, false, message);
        return { content: [{ type: "text" as const, text }], isError: true };
      }
    });
  }
  slimToolList(server);
  return server;
}

type ListTools = (request: unknown, extra: unknown) => Promise<{ tools: Record<string, unknown>[] }>;

/**
 * `tools/list` as the SDK builds it gives every tool a `$schema` URL and `execution: {taskSupport:
 * "forbidden"}`. No client acts on either, and the agent pays for both on every tool in every session.
 */
function slimToolList(server: McpServer): void {
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, ListTools> })._requestHandlers;
  const list = handlers.get("tools/list");
  if (!list) return;
  handlers.set("tools/list", async (request, extra) => {
    const res = await list(request, extra);
    const hide = isCodingAgent(server.server.getClientVersion()?.name) && process.env.SGX_MCP_TOOLS !== "all";
    return {
      ...res,
      tools: res.tools.filter((t) => !hide || !AGENT_HIDDEN.includes(String(t.name))).map(({ execution: _, inputSchema, ...t }) => {
        const { $schema: __, ...schema } = (inputSchema ?? {}) as Record<string, unknown>;
        return { ...t, inputSchema: schema };
      }),
    };
  });
}

/** Serve on stdio until the client closes it. Nothing but protocol messages may reach stdout. */
export async function serveMcp(root: string): Promise<void> {
  const session = new McpSession(root);
  const server = createMcpServer(session);
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    transport.onclose = resolve;
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await server.connect(transport);
  // Index while the client is still handshaking; tool calls wait for it.
  session.start().catch((err) => console.error("sgx mcp: indexing failed:", err));
  await closed;
  await session.close();
}

export interface SchemaCost {
  tools: { name: string; bytes: number; tokens: number }[];
  bytes: number;
  /** Estimated (~4 chars/token). */
  tokens: number;
}

/** The size of what `tools/list` sends, measured on the real response. */
export async function schemaCost(): Promise<SchemaCost> {
  const server = createMcpServer(new McpSession(process.cwd()));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "sgx-schema-cost", version: VERSION });
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  await client.close();
  await server.close();
  const rows = tools.map((t) => {
    const json = JSON.stringify(t);
    return { name: t.name, bytes: Buffer.byteLength(json), tokens: estimateTokens(json) };
  });
  const total = JSON.stringify(tools);
  return { tools: rows, bytes: Buffer.byteLength(total), tokens: estimateTokens(total) };
}

export function renderSchemaCost(c: SchemaCost): string {
  const w = Math.max(...c.tools.map((t) => t.name.length));
  return [
    `sgx mcp schema · ${c.tools.length} tools · ${fmtInt(c.bytes)} bytes · ~${fmtInt(c.tokens)} tok (est.)`,
    ...c.tools.map((t) => `${t.name.padEnd(w)}  ${String(t.bytes).padStart(5)} B  ~${t.tokens} tok`),
  ].join("\n");
}

export const mcpCommand: Command = {
  summary: "MCP server on stdio (--schema-cost prints the tool schema size)",
  owner: "T7",
  async run(ctx) {
    if (ctx.args.includes("--schema-cost")) {
      const cost = await schemaCost();
      ctx.out(ctx.json ? JSON.stringify(cost) : renderSchemaCost(cost));
      return 0;
    }
    await serveMcp(ctx.root);
    return 0;
  },
};
