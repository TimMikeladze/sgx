import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyFixture } from "../../test/helpers/repo.ts";
import { runV2 } from "./cli.ts";
import { configFile, enabledFor, readEnabled } from "./enabled.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function freshConfig(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sgx-config-"));
  const before = process.env.SGX_CONFIG_DIR;
  process.env.SGX_CONFIG_DIR = dir;
  cleanups.push(async () => {
    process.env.SGX_CONFIG_DIR = before;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

const setList = (list: unknown): void => {
  mkdirSync(process.env.SGX_CONFIG_DIR!, { recursive: true });
  writeFileSync(configFile(), JSON.stringify({ enabled: list }));
};

async function repo(): Promise<string> {
  const r = await copyFixture();
  cleanups.push(r.cleanup);
  return realpathSync(r.root);
}

/** `sgx mcp` over stdio: initialize, then tools/list; returns the tool names. */
async function mcpTools(cwd: string): Promise<string[]> {
  const proc = Bun.spawn([process.execPath, CLI, "mcp"], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, SGX_VECTORS: "0" } });
  const send = (m: unknown) => proc.stdin.write(`${JSON.stringify(m)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  await proc.stdin.flush();
  const reader = proc.stdout.getReader();
  let buf = "";
  for (;;) {
    const line = buf.split("\n").find((l) => l.includes('"id":2'));
    if (line) {
      proc.kill();
      return (JSON.parse(line).result.tools as { name: string }[]).map((t) => t.name);
    }
    const { value, done } = await reader.read();
    if (done) throw new Error(`sgx mcp ended before answering: ${buf}`);
    buf += new TextDecoder().decode(value);
  }
}

/** `sgx hook` as Claude Code runs it: a separate process, the event on stdin. */
async function hook(cwd: string, prompt: string): Promise<string> {
  const proc = Bun.spawn([process.execPath, CLI, "hook"], {
    cwd,
    stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "e", cwd, prompt })),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return out;
}

test("no list runs everywhere; a list covers its entries and what sits under them, on a path boundary", async () => {
  await freshConfig();
  const base = realpathSync(await mkdtemp(join(tmpdir(), "sgx-tree-")));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  for (const d of ["foo", "foobar", "foo/.worktrees/x", "clients/a"]) mkdirSync(join(base, d), { recursive: true });

  expect(readEnabled().list).toBeNull();
  expect(enabledFor(join(base, "foobar"))).toBe(true);

  setList([join(base, "foo"), join(base, "clients")]);
  expect(enabledFor(join(base, "foo"))).toBe(true);
  expect(enabledFor(join(base, "foo/.worktrees/x"))).toBe(true);
  expect(enabledFor(join(base, "clients/a"))).toBe(true);
  expect(enabledFor(join(base, "foobar"))).toBe(false);

  setList([]);
  expect(enabledFor(join(base, "foo"))).toBe(false);
});

test("a file that can't be read as a list turns sgx off rather than on everywhere", async () => {
  await freshConfig();
  const root = await repo();
  mkdirSync(process.env.SGX_CONFIG_DIR!, { recursive: true });
  writeFileSync(configFile(), "{ enabled: [");
  expect(readEnabled().error).toBeString();
  expect(enabledFor(root)).toBe(false);
  setList("~/workspace");
  expect(readEnabled().error).toContain("must be an array");
  expect(enabledFor(root)).toBe(false);
  expect(await runV2(root, ["enable"], () => {})).toBe(2);
});

test("the hook answers in a listed repository and stays silent, creating no .sgx, outside the list", async () => {
  await freshConfig();
  const on = await repo();
  const off = await repo();
  const fresh = await repo();
  // Both indexed the same way, so the only difference is the list.
  expect(await runV2(on, ["index"], () => {})).toBe(0);
  expect(await runV2(off, ["index"], () => {})).toBe(0);
  setList([on]);
  const prompt = "why do session tokens collide sometimes?";
  expect((await hook(on, prompt)).trim()).not.toBe("");
  expect(await hook(off, prompt)).toBe("");
  expect(await hook(fresh, prompt)).toBe("");
  expect(existsSync(join(fresh, ".sgx"))).toBe(false);
}, 60_000);

test("sgx mcp serves its tools in a listed repository and none, without indexing, outside it", async () => {
  await freshConfig();
  const on = await repo();
  const off = await repo();
  setList([on]);
  expect(await mcpTools(on)).toContain("find");
  expect(await mcpTools(off)).toEqual([]);
  expect(existsSync(join(off, ".sgx"))).toBe(false);
}, 60_000);

test("enable and disable edit the list; init adds its repository once a list exists", async () => {
  const dir = await freshConfig();
  const a = await repo();
  const b = await repo();
  const said: string[] = [];
  const out = (s: string) => void said.push(s);

  // Disabling with no list would mean "everywhere but here", which a list can't say.
  expect(await runV2(a, ["disable"], out)).toBe(2);
  mkdirSync(join(a, "src", "deep"), { recursive: true });
  expect(await runV2(a, ["enable", join(a, "src", "deep")], out)).toBe(0);
  expect(await runV2(a, ["enable"], out)).toBe(0);
  expect(readEnabled().list).toEqual([a]);

  await runV2(b, ["init", "--claude"], out);
  expect(readEnabled().list).toEqual([a, b]);

  expect(await runV2(a, ["disable", a], out)).toBe(0);
  expect(readEnabled().list).toEqual([b]);
  said.length = 0;
  expect(await runV2(a, ["enabled", "--json"], out)).toBe(0);
  expect(JSON.parse(said[0]!)).toMatchObject({ enabled: [b], here: false, error: null });

  // A repository covered by a parent entry can't be taken off on its own.
  // A repository a parent entry also covers can't be taken off on its own, even when listed itself.
  const parent = realpathSync(join(a, ".."));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ other: 1, enabled: [parent, a] }));
  expect(await runV2(a, ["disable"], out)).toBe(2);
  expect(JSON.parse(await readFile(join(dir, "config.json"), "utf8"))).toEqual({ other: 1, enabled: [parent, a] });
}, 60_000);
