import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { join } from "node:path";
import { makeTempRepo } from "../../test/helpers/repo.ts";
import { createMcpServer } from "./server.ts";
import { McpSession } from "./session.ts";

for (const mode of ["memory", "stdio"]) test(`structured code lookup over ${mode}`, async () => {
  const repo = await makeTempRepo();
  await repo.write("retry.ts", "export function retry() { return 42; }\n");
  const client = new Client({ name: "lookup-test", version: "1" });
  const session = new McpSession(repo.root);
  const server = createMcpServer(session);
  try {
    if (mode === "memory") {
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
    } else await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dir, "../cli.ts"), "mcp", "--root", repo.root], stderr: "pipe" }));
    const result = await client.callTool({ name: "lookup_candidates", arguments: { query: "retry.ts#retry", kind: "symbol", limit: 16, budget: 6000, expand: false } });
    const data = result.structuredContent as any;
    expect(data?.version).toBe(1);
    expect(JSON.parse((result.content as any)[0].text)).toEqual(data);
    const shown = await client.callTool({ name: "lookup_materialize", arguments: { expected: data.snapshot, handle: data.candidates[0].handle, budget: 4000 } });
    expect((shown.structuredContent as any).primary.code).toContain("return 42");
    const invalid = await client.callTool({ name: "lookup_candidates", arguments: { query: "retry", kind: "symbol", limit: 99, budget: 0, expand: false } });
    expect(invalid.isError).toBe(true);
  } finally { await client.close(); await server.close(); await session.close(); await repo.cleanup(); }
});
