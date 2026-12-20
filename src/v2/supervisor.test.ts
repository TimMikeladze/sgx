import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { copyFixture } from "../../test/helpers/repo.ts";

test("SGX_MCP_MODE=local: a live MCP client keeps working across an upgrade, failed replacement and recovery", async () => {
  const work = mkdtempSync(join(tmpdir(), "sgx-reload-"));
  const repo = await copyFixture();
  const checkout = resolve(import.meta.dir, "../..");
  const client = new Client({ name: "codex", version: "1" });
  let changed = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed++; });
  try {
    cpSync(join(checkout, "src"), join(work, "src"), { recursive: true });
    cpSync(join(checkout, "package.json"), join(work, "package.json"));
    symlinkSync(join(checkout, "node_modules"), join(work, "node_modules"), "dir");
    const file = join(work, "src/v2/tools.ts");
    const initial = readFileSync(file, "utf8");
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(work, "src/cli.ts"), "mcp"],
      cwd: repo.root, stderr: "ignore",
      env: { ...process.env, HOME: work, SGX_CONFIG_DIR: join(work, "config"), SGX_VECTORS: "0", SGX_MCP_TOOLS: "", SGX_MCP_MODE: "local" } as Record<string, string>,
    }));
    const names = async () => (await client.listTools()).tools.map(t => t.name);
    const read = () => client.callTool({ name: "read", arguments: { targets: ["src/auth/login.ts#login"] } });
    expect(await names()).toContain("explore");
    expect(JSON.stringify(await read())).toContain("store.set");
    // Explicit tool-list requests also run the update check. Two matching observations switch builds.
    writeFileSync(file, initial.replace('"explore", "read"', '"read"'));
    await names();
    expect(await names()).not.toContain("explore");
    expect(changed).toBeGreaterThan(0);
    writeFileSync(file, "invalid typescript !");
    await names();
    expect(await names()).toContain("read");
    const fallback = JSON.stringify(await read());
    expect(fallback).toContain("store.set");
    expect(fallback).toContain("could not load");
    writeFileSync(file, initial + "\n");
    await names();
    expect(await names()).toContain("explore");
    expect(JSON.stringify(await read())).not.toContain("could not load");
  } finally {
    await client.close();
    await repo.cleanup();
    rmSync(work, { recursive: true, force: true });
  }
}, 30_000);
