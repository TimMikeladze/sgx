import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyFixture } from "../../test/helpers/repo.ts";
import { runV2 } from "./cli.ts";
import { configFile, enabledFor, enabledReason, pruneEnabled, readEnabled } from "./enabled.ts";
import { renderStatus, statusOf } from "./cli.ts";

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
    // `sgx mcp` relays to a daemon started for this config dir.
    try {
      process.kill(JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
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

test("toggle without a path uses the current checkout from any subdirectory, and a path selects another", async () => {
  const config = await freshConfig();
  const a = await repo();
  const b = await repo();
  const cwd = join(a, "src", "auth");
  writeFileSync(configFile(), JSON.stringify({ enabled: [a, b], other: 42 }));
  const toggle = async (...paths: string[]) => {
    const proc = Bun.spawn([process.execPath, CLI, "toggle", ...paths, "--json"], {
      cwd, env: { ...process.env, SGX_CONFIG_DIR: config }, stdout: "pipe", stderr: "pipe",
    });
    const text = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    return JSON.parse(text);
  };
  expect(await toggle()).toMatchObject({ dir: a, enabled: false });
  expect(readEnabled().list).toEqual([b]);
  expect(await toggle()).toMatchObject({ dir: a, enabled: true });
  expect(await toggle(join(b, "src"))).toMatchObject({ dir: b, enabled: false });
  expect(JSON.parse(await readFile(configFile(), "utf8"))).toEqual({ enabled: [a], other: 42 });
  expect(await runV2(config, ["toggle"], () => {})).toBe(2);
  expect(await runV2(a, ["toggle", a, b], () => {})).toBe(2);
  expect(readEnabled().list).toEqual([a]);
});

test("toggle changes only the selected checkout under a parent or the default", async () => {
  await freshConfig();
  const a = await repo();
  const b = await repo();
  const parent = realpathSync(join(a, ".."));
  const out: string[] = [];
  const say = (s: string) => void out.push(s);
  for (const list of [null, [parent], [parent, a]]) {
    if (list) setList(list);
    expect(await runV2(a, ["toggle"], say)).toBe(0);
    expect(out.at(-1)).toContain("sgx off");
    expect(readEnabled().list).toEqual(list);
    expect(enabledFor(a)).toBe(false);
    expect(enabledFor(b)).toBe(true);
    expect(await runV2(a, ["doctor", "--json"], say)).toBe(0);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ enabled: false });
    expect(await runV2(a, ["enabled", "--json"], say)).toBe(0);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ disabledProjects: [a], here: false });
    expect(await runV2(a, ["toggle"], say)).toBe(0);
    expect(out.at(-1)).toContain("sgx on");
    expect(readEnabled().list).toEqual(list);
    expect(readEnabled().disabledProjects).toEqual([]);
    expect(enabledFor(a)).toBe(true);
  }
  setList([parent, a, b]);
  await runV2(a, ["toggle"], say);
  expect(await mcpTools(a)).toEqual([]);
  expect(await hook(a, "where are sessions kept")).toBe("");
  expect(await runV2(b, ["across", "login", "--enabled", "--json"], say)).toBe(0);
  expect(JSON.parse(out.at(-1)!).projects.map((p: { root: string }) => p.root)).toEqual([b]);
  expect(await runV2(a, ["enable"], say)).toBe(0);
  expect(enabledFor(a)).toBe(true);
  expect(await mcpTools(a)).toContain("explore");
}, 30_000);

test("toggle leaves malformed settings intact", async () => {
  await freshConfig();
  const a = await repo();
  for (const value of ["{", '{"disabledProjects":false}', '{"enabled":[null]}']) {
    writeFileSync(configFile(), value);
    expect(await runV2(a, ["toggle"], () => {})).toBe(2);
    expect(await readFile(configFile(), "utf8")).toBe(value);
    expect(enabledFor(a)).toBe(false);
  }
});

test("status says on or off and why, lists the tools only when on, and ends with the command list", async () => {
  await freshConfig();
  const a = await repo();
  const b = await repo();
  expect(enabledReason(a)).toMatchObject({ on: true, why: expect.stringContaining("no enabled list") });
  setList([a]);
  expect(statusOf(a)).toMatchObject({ on: true, why: expect.stringContaining("on the enabled list"), tools: expect.arrayContaining(["find", "read"]) });
  const off = statusOf(b);
  expect(off).toMatchObject({ on: false, why: expect.stringContaining("not on the enabled list"), tools: [] });
  const text = renderStatus(off);
  expect(text.split("\n")[0]).toBe(`sgx off · ${b}`);
  expect(text).toContain("Switch on: sgx toggle");
  expect(text).toContain("sgx doctor");
  writeFileSync(configFile(), JSON.stringify({ enabled: [a], disabledProjects: [a] }));
  expect(enabledReason(a)).toMatchObject({ on: false, why: expect.stringContaining("disabledProjects") });
});

test("enabled --prune drops entries whose directory is gone and keeps the rest of the file", async () => {
  await freshConfig();
  const a = await repo();
  const gone = join(tmpdir(), "sgx-gone-" + Date.now());
  writeFileSync(configFile(), JSON.stringify({ enabled: [a, gone], disabledProjects: [gone + "-2"], other: 1 }));
  expect(pruneEnabled()).toEqual([gone, gone + "-2"]);
  expect(JSON.parse(await readFile(configFile(), "utf8"))).toEqual({ enabled: [a], other: 1 });
  expect(pruneEnabled()).toEqual([]);
});
