/** Keep the host's stdio connection while replacing the tool implementation after an upgrade. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, type Implementation } from "@modelcontextprotocol/sdk/types.js";
import pkg from "../../package.json" with { type: "json" };
import { enabledFor } from "./enabled.ts";
import { instructions, serveV2Mcp } from "./mcp.ts";
import { checkUpdates } from "./updates.ts";
import { mcpArgs, publishRuntime, tryBuild } from "./runtime.ts";
import { configuredTools, offeredTools } from "./tools.ts";

async function connect(root: string, host: Implementation, local: boolean) {
  const client = new Client(host);
  let done: Promise<void> | undefined;
  let stop: (() => void) | undefined;
  let alive = true;
  client.onclose = () => { alive = false; };
  const close = async () => {
    stop?.();
    await client.close().catch(() => {});
    await done?.catch(() => {});
  };
  const timeout = 10_000;
  try {
    if (local) {
      // Normal startup stays in this process. Only an upgrade needs a fresh module graph.
      const [a,b] = InMemoryTransport.createLinkedPair();
      const until = new Promise<void>(resolve => { stop = resolve; });
      done = serveV2Mcp(root, a, until);
      await Promise.race([client.connect(b, { timeout }), done]);
    } else {
      // Use the installed entry point, never a command from the indexed checkout.
      const transport = new StdioClientTransport({
        command: process.execPath, args: mcpArgs, cwd: root,
        env: { ...process.env, SGX_MCP_BACKEND: "1" } as Record<string,string>,
      });
      await client.connect(transport, { timeout });
    }
    const list = await client.listTools(undefined, { timeout });
    return { client, list, close, alive: () => alive };
  } catch (err) {
    await close();
    throw err;
  }
}

export async function supervise(root: string) {
  const initial = tryBuild();
  const front = new Server({ name: "sgx", version: pkg.version }, {
    capabilities: { tools: { listChanged: true } },
    instructions: enabledFor(root) ? instructions(new Set(offeredTools(root))) : "",
  });
  let backend: Awaited<ReturnType<typeof connect>> | undefined;
  let build = initial?.id ?? "";
  let config = "";
  let warning = "";
  let pending: Promise<void> | undefined;
  let busy = 0;
  let stopping = false;
  let retryAt = 0;
  let announced = false;
  let lastSeen = build;
  let nextUpdateCheck = 0;
  const refresh = async () => {
    if (busy || stopping) return;
    const enabled = enabledFor(root);
    if (!enabled) {
      if (backend) {
        const previous = backend;
        backend = undefined;
        publishRuntime(root, null);
        await front.sendToolListChanged().catch(() => {});
        await previous.close();
      }
      return;
    }
    if (Date.now() >= nextUpdateCheck) {
      nextUpdateCheck = Date.now() + 60_000;
      void checkUpdates();
    }
    const disk = tryBuild();
    const settings = JSON.stringify(configuredTools(root));
    const notice = () => publishRuntime(root, { build, warning });
    if (!disk) {
      warning = "SGX installation unavailable. Check the installation and reconnect if this persists.";
      notice();
      return;
    }
    // Wait one poll for a stable set of files during a multi-file update.
    if (backend && disk.id !== lastSeen && disk.id !== build) {
      lastSeen = disk.id;
      retryAt = 0; // A repaired installation need not wait for a failed build's retry deadline.
      notice();
      return;
    }
    lastSeen = disk.id;
    if (backend?.alive() && disk.id === build && config === settings) {
      warning = "";
      notice();
      return;
    }
    if (Date.now() < retryAt) return notice();
    try {
      const host = front.getClientVersion() ?? { name: "agent", version: "0" };
      const fresh = await connect(root, host, disk.id === initial?.id && !backend);
      const previous = backend;
      backend = fresh;
      build = disk.id;
      retryAt = 0;
      config = settings;
      warning = "";
      notice();
      if (announced) await front.sendToolListChanged().catch(() => {});
      await previous?.close();
    } catch {
      retryAt = Date.now() + 30_000;
      warning = "SGX could not load the updated tools. Retrying in 30 seconds. Check sgx doctor and reconnect if this persists.";
      notice();
    }
  };
  const check = () => pending ??= refresh().catch(() => {
    warning = "SGX could not check for updates. Run sgx doctor to check this connection.";
    publishRuntime(root, { build, warning });
  }).finally(() => { pending = undefined; });
  const run = async <T>(fn: (b: NonNullable<typeof backend>) => Promise<T>, idle: T): Promise<T> => {
    if (pending || !backend?.alive() || !enabledFor(root)) await check();
    if (!backend || !enabledFor(root)) return idle;
    busy++;
    try {
      return await fn(backend);
    } finally {
      busy--;
    }
  };
  front.setRequestHandler(ListToolsRequestSchema, async () => {
    if (announced) await check();
    const list = await run(async b => b.list, { tools: [] });
    announced = true;
    return list;
  });
  front.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const idle = { isError: true, content: [{ type: "text" as const, text: warning || "SGX is disabled or unavailable. Run sgx doctor." }] };
    return run(async b => {
      const result = await b.client.request(request, CallToolResultSchema, { signal: extra.signal });
      if (warning) result.content.push({ type: "text", text: warning });
      return result;
    }, idle);
  });
  const closed = new Promise<void>(resolve => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
  let interval: ReturnType<typeof setInterval> | undefined;
  front.oninitialized = () => {
    void check();
    interval = setInterval(() => void check(), 10_000);
    interval.unref();
  };
  await front.connect(new StdioServerTransport());
  await closed;
  stopping = true;
  clearInterval(interval);
  await pending;
  await backend?.close();
  publishRuntime(root, null);
}
