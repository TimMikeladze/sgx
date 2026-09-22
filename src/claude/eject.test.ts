import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { main } from "../cli.ts";
import { ejectGlobal, ejectRepo } from "./eject.ts";
import { initGlobal } from "./global.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function repo(): Promise<TempRepo> {
  const r = await fixtureWithHistory();
  cleanups.push(() => r.cleanup());
  return r;
}

async function home(): Promise<string> {
  const h = await mkdtemp(join(tmpdir(), "sgx-eject-home-"));
  cleanups.push(async () => { await Bun.$`rm -rf ${h}`; });
  return h;
}

test("eject reverses init for every agent, removing files only sgx filled", async () => {
  const r = await repo();
  const out: string[] = [];
  expect(await main(["init", "--claude", "--codex", "--fx", "--opencode", "--classic", "--root", r.root], (t) => out.push(t))).toBe(0);
  for (const p of [".mcp.json", ".claude/settings.json", ".codex/config.toml", "AGENTS.md", "opencode.json", ".opencode/plugins/sgx.js", ".sgx/graph.db"]) {
    expect(existsSync(join(r.root, p))).toBeTrue();
  }

  out.length = 0;
  expect(await main(["eject", "--root", r.root], (t) => out.push(t))).toBe(0);
  // Files that held nothing but sgx's entries are gone, along with their directories.
  for (const p of [".mcp.json", ".claude", ".codex", "AGENTS.md", "opencode.json", ".opencode", ".sgx"]) {
    expect(existsSync(join(r.root, p))).toBeFalse();
  }
  // A second eject has nothing to say and still succeeds.
  out.length = 0;
  expect(await main(["eject", "--root", r.root], (t) => out.push(t))).toBe(0);
  expect(out).toEqual(["nothing to eject (sgx was not wired here)"]);
});

test("eject keeps what is not sgx's, and keeps sgx.json's own settings", async () => {
  const r = await repo();
  await main(["init", "--claude", "--classic", "--root", r.root], () => {});
  await r.write("AGENTS.md", "project rules\n");
  await r.write("sgx.json", JSON.stringify({ wiring: "classic", exclude: ["docs/"], concepts: { x: "y" } }));
  const settings = JSON.parse(readFileSync(join(r.root, ".claude", "settings.json"), "utf8"));
  settings.hooks.PreToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: "echo not ours" }] });
  await r.write(".claude/settings.json", JSON.stringify(settings));
  await r.write(".opencode/plugins/sgx.js", "// someone else's plugin\n");

  expect(await main(["eject", "--root", r.root], () => {})).toBe(0);
  const left = JSON.parse(readFileSync(join(r.root, ".claude", "settings.json"), "utf8"));
  expect(JSON.stringify(left)).toContain("echo not ours");
  expect(readFileSync(join(r.root, "AGENTS.md"), "utf8")).toBe("project rules\n");
  expect(readFileSync(join(r.root, ".opencode/plugins/sgx.js"), "utf8")).toContain("someone else's");
  const cfg = JSON.parse(readFileSync(join(r.root, "sgx.json"), "utf8"));
  expect(cfg).toEqual({ exclude: ["docs/"], concepts: { x: "y" } });
});

test("--keep-index leaves .sgx/ behind", async () => {
  const r = await repo();
  await main(["init", "--claude", "--root", r.root], () => {});
  expect(await main(["eject", "--keep-index", "--root", r.root], () => {})).toBe(0);
  expect(existsSync(join(r.root, ".sgx"))).toBeTrue();
  expect(existsSync(join(r.root, ".mcp.json"))).toBeFalse();
});

test("eject --global strips every home file and removes only the plugin", async () => {
  const r = await repo();
  const h = await home();
  await initGlobal({ home: h, claude: true, codex: true, fx: true, opencode: true, mode: "classic" });
  for (const p of [".claude.json", ".claude/settings.json", ".codex/config.toml", ".fx/mcp.json", ".fx/AGENTS.md", ".config/opencode/opencode.json", ".config/opencode/AGENTS.md", ".config/opencode/plugins/sgx.js"]) {
    expect(existsSync(join(h, p)), p).toBeTrue();
  }

  await ejectGlobal({ home: h });
  for (const p of [".claude.json", ".claude/settings.json", ".codex/config.toml", ".fx/mcp.json", ".fx/AGENTS.md", ".config/opencode/opencode.json", ".config/opencode/AGENTS.md"]) {
    expect(existsSync(join(h, p)), p).toBeTrue();
  }
  expect(existsSync(join(h, ".config/opencode/plugins/sgx.js"))).toBeFalse();
  expect(JSON.parse(readFileSync(join(h, ".claude.json"), "utf8")).mcpServers).toBeUndefined();
  expect(readFileSync(join(h, ".fx/AGENTS.md"), "utf8")).not.toContain("sgx:start");
  expect(readFileSync(join(h, ".codex/config.toml"), "utf8")).not.toContain("mcp_servers.sgx");
});

test("ejectRepo is idempotent on an unwired repo", async () => {
  const r = await repo();
  expect((await ejectRepo(r.root)).every((x) => x.changes.length === 0)).toBeTrue();
});
