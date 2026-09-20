import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_ENV, fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { main } from "../cli.ts";
import { openGraph } from "../db/graph.ts";
import { initClaude } from "./init.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function repo(): Promise<TempRepo> {
  const r = await fixtureWithHistory();
  cleanups.push(() => r.cleanup());
  return r;
}

const CLI = join(import.meta.dir, "..", "cli.ts");

/** Run `sgx hook <which>` as a real process with the hook JSON on stdin, as Claude Code does. */
async function runHook(root: string, which: string, input: unknown): Promise<{ stdout: string; code: number }> {
  const proc = Bun.spawn([process.execPath, CLI, "hook", which], {
    cwd: root,
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...GIT_ENV },
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { stdout, code };
}

test("post-edit hook: a signature change with stale callers returns the spec JSON; a clean edit prints nothing", async () => {
  const r = await repo();
  const file = join(r.root, "src/auth/login.ts");
  const orig = await Bun.file(file).text();

  await Bun.write(file, orig.replace("opts: LoginOpts = {}", "opts: LoginOpts, extra: string"));
  const hit = await runHook(r.root, "post-edit", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: file }, cwd: r.root });
  expect(hit.code).toBe(0);
  const json = JSON.parse(hit.stdout);
  expect(Object.keys(json)).toEqual(["hookSpecificOutput"]);
  expect(json.hookSpecificOutput.hookEventName).toBe("PostToolUse");
  expect(json.hookSpecificOutput.additionalContext).toContain("warn signature-changed src/auth/login.ts:");
  expect(json.hookSpecificOutput.additionalContext).toContain("call sites in unchanged files: src/cli.ts:5, tests/login.ts:4");

  await Bun.write(file, orig);
  const clean = await runHook(r.root, "post-edit", { tool_name: "Write", tool_input: { file_path: file } });
  expect(clean).toEqual({ stdout: "", code: 0 });
});

test("post-edit hook ignores files outside the repo, missing paths and garbage input", async () => {
  const r = await repo();
  expect((await runHook(r.root, "post-edit", { tool_input: { file_path: "/etc/hosts" } })).stdout).toBe("");
  expect((await runHook(r.root, "post-edit", { tool_input: {} })).stdout).toBe("");
  expect((await runHook(r.root, "post-edit", "not an object")).code).toBe(0);
});

test("session-start hook prints the repo map and, on compact, resets the ledger", async () => {
  const r = await repo();
  const start = await runHook(r.root, "session-start", { hook_event_name: "SessionStart", source: "startup" });
  expect(start.code).toBe(0);
  expect(start.stdout).toMatch(/^repo map · ~[\d,]+\/1,500 tok/);
  expect(start.stdout).toContain("src/auth/ (3 files)");
  expect(start.stdout).toContain("fn login(user: User, opts: LoginOpts = {}): Session  login.ts:17");
  expect(start.stdout).not.toContain("open errors");

  const count = () => {
    const g = openGraph(r.root);
    try {
      return g.stmt<{ n: number }, []>("SELECT count(*) AS n FROM ledger_resets").get()!.n;
    } finally {
      g.close();
    }
  };
  expect(count()).toBe(0);
  await runHook(r.root, "session-start", { source: "compact" });
  expect(count()).toBe(1);
});

test("session-start hook lists open error findings", async () => {
  const r = await repo();
  const file = join(r.root, "src/auth/login.ts");
  await Bun.write(file, (await Bun.file(file).text()).replace("export function validate", "function validate"));
  const start = await runHook(r.root, "session-start", { source: "resume" });
  expect(start.stdout).toContain("open errors (1):");
  expect(start.stdout).toMatch(/error removed-export src\/auth\/login\.ts:\d+ validate is no longer exported/);
});

test("hook with an unknown subcommand fails with usage", async () => {
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    expect(await main(["hook", "nope"])).toBe(2);
    expect(errors[0]).toContain("usage: sgx hook");
  } finally {
    console.error = orig;
  }
});

test("init --claude twice keeps existing .mcp.json and settings entries and adds sgx once", async () => {
  const r = await repo();
  await writeFile(
    join(r.root, ".mcp.json"),
    JSON.stringify({ mcpServers: { other: { command: "other-server", args: ["--x"] } }, custom: { keep: true } }, null, 2),
  );
  await mkdir(join(r.root, ".claude"), { recursive: true });
  const existing = {
    permissions: { allow: ["Bash(bun test)"] },
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "echo hello" }] }],
      PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo bash" }] }],
      Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }],
    },
  };
  await writeFile(join(r.root, ".claude", "settings.json"), JSON.stringify(existing, null, 2));

  const outputs: string[] = [];
  expect(await main(["init", "--claude", "--root", r.root], (t) => outputs.push(t))).toBe(0);
  expect(outputs[0]).toContain("initialised .sgx/");
  expect(outputs[0]).toContain(".mcp.json: added mcpServers.sgx → ");
  expect(outputs[0]).toContain(".claude/settings.json: added hooks.SessionStart → ");
  expect(outputs[0]).toContain(".claude/settings.json: added hooks.PostToolUse (Edit|Write|MultiEdit) → ");
  expect(existsSync(join(r.root, ".sgx", "graph.db"))).toBe(true);

  const mcp1 = await readFile(join(r.root, ".mcp.json"), "utf8");
  const settings1 = await readFile(join(r.root, ".claude", "settings.json"), "utf8");
  const mcp = JSON.parse(mcp1);
  const settings = JSON.parse(settings1);
  expect(mcp.mcpServers.other).toEqual({ command: "other-server", args: ["--x"] });
  expect(mcp.custom).toEqual({ keep: true });
  expect(mcp.mcpServers.sgx.type).toBe("stdio");
  expect(mcp.mcpServers.sgx.args.at(-1)).toBe("mcp");
  expect(mcp.mcpServers.sgx.command).toBe(process.execPath);
  expect(settings.permissions).toEqual(existing.permissions);
  expect(settings.hooks.Stop).toEqual(existing.hooks.Stop);
  expect(settings.hooks.SessionStart[0]).toEqual(existing.hooks.SessionStart[0]);
  expect(settings.hooks.SessionStart).toHaveLength(2);
  expect(settings.hooks.SessionStart[1].hooks[0].command).toMatch(/hook session-start$/);
  expect(settings.hooks.PostToolUse[0]).toEqual(existing.hooks.PostToolUse[0]);
  expect(settings.hooks.PostToolUse).toHaveLength(2);
  expect(settings.hooks.PostToolUse[1].matcher).toBe("Edit|Write|MultiEdit");
  expect(settings.hooks.PostToolUse[1].hooks[0].command).toMatch(/hook post-edit$/);

  // Second run: nothing to add, files byte-identical.
  outputs.length = 0;
  expect(await main(["init", "--claude", "--root", r.root], (t) => outputs.push(t))).toBe(0);
  expect(outputs[0]).toContain(".mcp.json: unchanged");
  expect(outputs[0]).toContain(".claude/settings.json: unchanged");
  expect(await readFile(join(r.root, ".mcp.json"), "utf8")).toBe(mcp1);
  expect(await readFile(join(r.root, ".claude", "settings.json"), "utf8")).toBe(settings1);
});

test("init --claude on a bare repo creates both files; an existing sgx entry is never replaced", async () => {
  const r = await repo();
  await main(["init", "--claude", "--root", r.root], () => {});
  const mcp = JSON.parse(await readFile(join(r.root, ".mcp.json"), "utf8"));
  mcp.mcpServers.sgx = { command: "/custom/sgx", args: ["mcp"] };
  await writeFile(join(r.root, ".mcp.json"), JSON.stringify(mcp));
  await initClaude(r.root);
  expect(JSON.parse(await readFile(join(r.root, ".mcp.json"), "utf8")).mcpServers.sgx.command).toBe("/custom/sgx");
});

test("init --claude refuses invalid JSON, leaves every file untouched and writes nothing outside the repo", async () => {
  const r = await repo();
  await writeFile(join(r.root, ".mcp.json"), "{ not json");
  const home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    expect(await main(["init", "--claude", "--root", r.root], () => {})).toBe(1);
  } finally {
    console.error = orig;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
  expect(errors[0]).toContain(".mcp.json is not valid JSON");
  expect(await readFile(join(r.root, ".mcp.json"), "utf8")).toBe("{ not json");
  expect(existsSync(join(r.root, ".claude", "settings.json"))).toBe(false);
  expect(await readdir(home)).toEqual([]);
});

test("init --claude rejects config symlinks outside the repo before either write", async () => {
  const { symlink } = await import("node:fs/promises");
  const r = await repo();
  const outside = await mkdtemp(join(tmpdir(), "sgx-outside-"));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(r.root, ".claude"));
  await expect(initClaude(r.root)).rejects.toThrow("outside");
  expect(existsSync(join(r.root, ".mcp.json"))).toBe(false);
  expect(await readdir(outside)).toEqual([]);
  await rm(join(r.root, ".claude"));
  await symlink(join(outside, "missing.json"), join(r.root, ".mcp.json"));
  await expect(initClaude(r.root)).rejects.toThrow("symlink");
  expect(await readdir(outside)).toEqual([]);
});
