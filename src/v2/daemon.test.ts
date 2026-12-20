import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { copyFixture } from "../../test/helpers/repo.ts";

const checkout = resolve(import.meta.dir, "../..");

/** A copy of this checkout, so a test can change sgx's own code under a running daemon. */
function install(work: string): string {
  cpSync(join(checkout, "src"), join(work, "src"), { recursive: true });
  cpSync(join(checkout, "package.json"), join(work, "package.json"));
  symlinkSync(join(checkout, "node_modules"), join(work, "node_modules"), "dir");
  return join(work, "src/cli.ts");
}

function setup(work: string) {
  const config = join(work, "config");
  const port = 41000 + Math.floor(Math.random() * 4000);
  const env = {
    ...process.env, HOME: work, SGX_CONFIG_DIR: config, SGX_PORT: String(port), SGX_VECTORS: "0", SGX_MCP_TOOLS: "",
    SGX_UPDATE_CHECK: "0", SGX_DAEMON_POLL_MS: "300",
  } as Record<string, string>;
  const daemon = () => {
    try {
      return JSON.parse(readFileSync(join(config, "daemon.json"), "utf8")) as { pid: number; port: number; build: string };
    } catch {
      return null;
    }
  };
  const stop = () => {
    const d = daemon();
    if (d) try { process.kill(d.pid, "SIGTERM"); } catch {}
  };
  return { env, port, daemon, stop };
}

async function connect(cli: string, cwd: string, env: Record<string, string>, name = "claude-code") {
  const client = new Client({ name, version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], cwd, stderr: "ignore", env }));
  return client;
}

test("two relays share one daemon, and a request names its project", async () => {
  const work = mkdtempSync(join(tmpdir(), "sgx-daemon-"));
  const repo = await copyFixture();
  const { env, daemon, stop } = setup(work);
  const cli = join(checkout, "src/cli.ts");
  const a = await connect(cli, repo.root, env);
  const b = await connect(cli, repo.root, env, "codex");
  try {
    expect((await a.listTools()).tools.map((t) => t.name)).toContain("explore");
    const read = await b.callTool({ name: "read", arguments: { targets: ["src/auth/login.ts#login"] } });
    expect(JSON.stringify(read)).toContain("store.set");
    const d = daemon()!;
    expect(d.pid).toBeGreaterThan(0);
    const info = (await (await fetch(`http://127.0.0.1:${d.port}/api/daemon`)).json()) as { projects: string[] };
    expect(info.projects).toEqual([realpathSync(repo.root)]);
    // Without a project there is nothing to answer from.
    const res = await fetch(`http://127.0.0.1:${d.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("x-sgx-root");
    // A direct HTTP client names it with the header.
    const direct = await fetch(`http://127.0.0.1:${d.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-sgx-root": repo.root },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(JSON.stringify(await direct.json())).toContain('"name":"find"');
  } finally {
    await a.close();
    await b.close();
    stop();
    await repo.cleanup();
    rmSync(work, { recursive: true, force: true });
  }
}, 60_000);

test("the daemon hands off to new code without dropping a live client, and keeps serving when new code fails", async () => {
  const work = mkdtempSync(join(tmpdir(), "sgx-handoff-"));
  const repo = await copyFixture();
  const { env, daemon, stop } = setup(work);
  const cli = install(work);
  const client = await connect(cli, repo.root, env);
  let changed = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed++; });
  const names = async () => (await client.listTools()).tools.map((t) => t.name);
  const read = () => client.callTool({ name: "read", arguments: { targets: ["src/auth/login.ts#login"] } });
  const until = async (ok: () => boolean | Promise<boolean>, ms = 20_000) => {
    const end = Date.now() + ms;
    while (!(await ok())) {
      if (Date.now() > end) throw new Error("timed out");
      await Bun.sleep(100);
    }
  };
  try {
    expect(await names()).toContain("explore");
    const first = daemon()!;
    const file = join(work, "src/v2/tools.ts");
    const initial = readFileSync(file, "utf8");
    writeFileSync(file, initial.replace('"explore", "read"', '"read"'));
    await until(() => (daemon()?.pid ?? first.pid) !== first.pid);
    expect(daemon()!.port).toBe(first.port);
    expect(await names()).not.toContain("explore");
    expect(changed).toBeGreaterThan(0);
    expect(JSON.stringify(await read())).toContain("store.set");

    // A successor that can't load exits before taking over; the running daemon keeps the port.
    const second = daemon()!;
    writeFileSync(file, "invalid typescript !");
    await until(async () => JSON.stringify(await read()).includes("could not load"));
    expect(daemon()!.pid).toBe(second.pid);
    expect(await names()).toContain("read");
  } finally {
    await client.close();
    stop();
    await repo.cleanup();
    rmSync(work, { recursive: true, force: true });
  }
}, 90_000);
