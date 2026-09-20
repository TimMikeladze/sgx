import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import pkg from "../../package.json" with { type: "json" };
import type { Command } from "../cli.ts";
import { estimateTokens, fmtInt } from "../render/tokens.ts";
import { INSTRUCTIONS } from "./instructions.ts";
import { McpSession } from "./session.ts";
import { TOOLS } from "./tools.ts";
import { remoteNotice } from "../sources/store.ts";

const VERSION: string = pkg.version;

/** An MCP server with the registered tools bound to `session`. Legacy text responses end with `· epoch N` (docs/spec.md §8). */
export function createMcpServer(session: McpSession): McpServer {
  const server = new McpServer({ name: "sgx", version: VERSION }, { instructions: INSTRUCTIONS });
  for (const t of TOOLS) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.shape }, async (args: unknown) => {
      try {
        const out = await t.run(session, args as never);
        if (out.structuredContent) return {
          structuredContent: out.structuredContent,
          content: [{ type: "text" as const, text: JSON.stringify(out.structuredContent) }],
        };
        const { graph } = await session.ready();
        // Mirrored remote content is announced before it is read, every time it appears.
        const notice = remoteNotice(out.text);
        const text = `${notice ? `${notice}\n\n` : ""}${out.text}\n· epoch ${graph.epoch()}`;
        return { content: [{ type: "text" as const, text }], ...(out.isError ? { isError: true } : {}) };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    });
  }
  return server;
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
