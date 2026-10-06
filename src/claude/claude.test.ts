import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GIT_ENV, fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { main } from "../cli.ts";
import { openGraph } from "../db/graph.ts";
import { DEFERRED_LINE, ROUTING_LINE } from "../mcp/instructions.ts";
import { forgetReads, sessionReads } from "./hook.ts";
import { initClaude } from "./init.ts";
import { CODEX_EDIT_MATCHER, initCodex, mergeCodex } from "./codex.ts";
import { FX_APPROVAL_NOTE, FX_END, FX_START, initFx, mergeAgents } from "./fx.ts";
import { MOD_PLUGIN, initGlobal, installMod, type ClaudeCli } from "./global.ts";
import { pluginHooksJson, pluginPlan } from "./plugin.ts";
import { ejectGlobal } from "./eject.ts";
import { initOpencode, mergeOpencode } from "./opencode.ts";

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
async function runHook(root: string, which: string, input: unknown, extra: string[] = [], env: Record<string, string | undefined> = {}): Promise<{ stdout: string; code: number }> {
  const proc = Bun.spawn([process.execPath, CLI, "hook", which, ...extra], {
    cwd: root,
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...GIT_ENV, CLAUDE_PROJECT_DIR: undefined, ...env },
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

test("twin hooks (project and user settings both installed): one answers, the other stays quiet", async () => {
  const r = await repo();
  const event = { hook_event_name: "SessionStart", source: "startup", session_id: "s1" };
  const [a, b] = await Promise.all([runHook(r.root, "session-start", event), runHook(r.root, "session-start", event)]);
  expect([a.stdout, b.stdout].filter((t) => t.includes("repo map")).length).toBe(1);
  expect(a.code + b.code).toBe(0);
  // Another session, or the same one after a compact, is a new event.
  expect((await runHook(r.root, "session-start", { ...event, session_id: "s2" })).stdout).toContain("repo map");
  expect((await runHook(r.root, "session-start", { ...event, source: "compact" })).stdout).toContain("repo map");
  // Without a session id there is nothing to pair on, so every run answers.
  const bare = { hook_event_name: "SessionStart", source: "startup" };
  expect((await runHook(r.root, "session-start", bare)).stdout).toContain("repo map");
  expect((await runHook(r.root, "session-start", bare)).stdout).toContain("repo map");
});

test("session-start hook prints the repo map and, on compact, resets the ledger", async () => {
  const r = await repo();
  const start = await runHook(r.root, "session-start", { hook_event_name: "SessionStart", source: "startup" });
  expect(start.code).toBe(0);
  // The routing line comes first: the map orients, but only this redirects grep to the tools.
  expect(start.stdout).toMatch(new RegExp(`^${[ROUTING_LINE, DEFERRED_LINE].join("\n").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n\nrepo map · ~[\\d,]+/750 tok`));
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

test("session-start hook still finishes when the caller leaves stdin open", async () => {
  const r = await repo();
  // A shell pipeline or a hand-run hook holds stdin open with nothing to read; the bounded wait must
  // give up and run with no input rather than hang the agent's session start.
  const proc = Bun.spawn([process.execPath, CLI, "hook", "session-start"], {
    cwd: r.root,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...GIT_ENV },
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(code).toBe(0);
  expect(stdout).toContain("repo map · ~");
}, 20_000);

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
  expect(await main(["init", "--claude", "--classic", "--root", r.root], (t) => outputs.push(t))).toBe(0);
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
  // No server-wide alwaysLoad: it would load all 20 tools and override sgx's own per-tool marks.
  expect(mcp.mcpServers.sgx.alwaysLoad).toBeUndefined();
  expect(settings.permissions).toEqual(existing.permissions);
  expect(settings.hooks.Stop).toEqual(existing.hooks.Stop);
  expect(settings.hooks.SessionStart[0]).toEqual(existing.hooks.SessionStart[0]);
  expect(settings.hooks.SessionStart).toHaveLength(2);
  expect(settings.hooks.SessionStart[1].hooks[0].command).toMatch(/hook session-start$/);
  expect(settings.hooks.PostToolUse[0]).toEqual(existing.hooks.PostToolUse[0]);
  expect(settings.hooks.PostToolUse).toHaveLength(5);
  expect(settings.hooks.PostToolUse[1].matcher).toBe("Edit|Write|MultiEdit");
  expect(settings.hooks.PostToolUse[1].hooks[0].command).toMatch(/hook post-edit$/);
  // The guard before a search, and the trace after an sgx call (docs/guard.md).
  // The pre-edit brief and the read prefetch: the graph's answers pushed, unasked (the agent-harness plan §4, removed in 14587b2).
  expect(settings.hooks.PreToolUse[0].matcher).toBe("Edit|Write|MultiEdit");
  expect(settings.hooks.PreToolUse[0].hooks[0].command).toMatch(/hook pre-edit$/);
  expect(settings.hooks.PostToolUse[2].matcher).toBe("Read");
  expect(settings.hooks.PostToolUse[2].hooks[0].command).toMatch(/hook post-read$/);
  expect(settings.hooks.PreToolUse[1].matcher).toBe("Bash|Grep|Glob|Read");
  expect(settings.hooks.PreToolUse[1].hooks[0].command).toMatch(/hook pre-tool$/);
  expect(settings.hooks.PostToolUse[3].matcher).toBe("mcp__sgx__.*");
  expect(settings.hooks.PostToolUse[3].hooks[0].command).toMatch(/hook post-tool$/);
  // A failed sgx launch in the shell is named, both when the line succeeds and when it fails.
  expect(settings.hooks.PostToolUse[4].matcher).toBe("Bash");
  expect(settings.hooks.PostToolUseFailure[0].hooks[0].command).toMatch(/hook post-shell$/);

  // Second run: nothing to add, files byte-identical.
  outputs.length = 0;
  expect(await main(["init", "--claude", "--classic", "--root", r.root], (t) => outputs.push(t))).toBe(0);
  expect(outputs[0]).toContain(".mcp.json: unchanged");
  expect(outputs[0]).toContain(".claude/settings.json: unchanged");
  expect(await readFile(join(r.root, ".mcp.json"), "utf8")).toBe(mcp1);
  expect(await readFile(join(r.root, ".claude", "settings.json"), "utf8")).toBe(settings1);
});

test("init --claude on a bare repo creates both files; an existing sgx entry is never replaced", async () => {
  const r = await repo();
  await main(["init", "--claude", "--classic", "--root", r.root], () => {});
  const mcp = JSON.parse(await readFile(join(r.root, ".mcp.json"), "utf8"));
  mcp.mcpServers.sgx = { command: "/custom/sgx", args: ["mcp"], alwaysLoad: true };
  await writeFile(join(r.root, ".mcp.json"), JSON.stringify(mcp));
  await initClaude(r.root, { mode: "classic" });
  const kept = JSON.parse(await readFile(join(r.root, ".mcp.json"), "utf8")).mcpServers.sgx;
  expect(kept.command).toBe("/custom/sgx");
  // An install that earlier versions gave a server-wide `alwaysLoad` loses it; the command is untouched.
  expect(kept.alwaysLoad).toBeUndefined();

  // A user's explicit choice stays.
  mcp.mcpServers.sgx = { command: "/custom/sgx", args: ["mcp"], alwaysLoad: false };
  await writeFile(join(r.root, ".mcp.json"), JSON.stringify(mcp));
  await initClaude(r.root, { mode: "classic" });
  expect(JSON.parse(await readFile(join(r.root, ".mcp.json"), "utf8")).mcpServers.sgx.alwaysLoad).toBe(false);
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

test("init --codex writes project-scoped TOML, keeps what is there, and is idempotent", async () => {
  const r = await repo();
  // A config Codex already has: the merge appends blocks and must not disturb a line of it.
  await mkdir(join(r.root, ".codex"), { recursive: true });
  await writeFile(join(r.root, ".codex", "config.toml"), '# mine\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-server"\n');

  const outputs: string[] = [];
  expect(await main(["init", "--codex", "--root", r.root], (t) => outputs.push(t))).toBe(0);
  expect(outputs[0]).toContain(".codex/config.toml: added mcp_servers.sgx → ");
  expect(outputs[0]).toContain(".codex/config.toml: added hooks.SessionStart → ");
  expect(outputs[0]).toContain(`.codex/config.toml: added hooks.PostToolUse (${CODEX_EDIT_MATCHER}) → `);

  const text = await readFile(join(r.root, ".codex", "config.toml"), "utf8");
  const toml = Bun.TOML.parse(text) as Record<string, any>;
  expect(toml.model).toBe("gpt-5"); // untouched
  expect(toml.mcp_servers.other.command).toBe("other-server");
  expect(toml.mcp_servers.sgx.args).toContain("mcp");
  // Codex's edit tool is `apply_patch`; Claude's names ride along so one repo serves both agents.
  expect(toml.hooks.PostToolUse[0].matcher).toBe(CODEX_EDIT_MATCHER);
  expect(toml.hooks.PostToolUse[0].hooks[0].command).toContain("hook post-edit");
  expect(toml.hooks.SessionStart[0].hooks[0].command).toContain("hook session-start");

  // Running it again adds nothing and rewrites nothing.
  const again: string[] = [];
  expect(await main(["init", "--codex", "--root", r.root], (t) => again.push(t))).toBe(0);
  expect(again[0]).toContain(".codex/config.toml: unchanged (sgx already configured)");
  expect(await readFile(join(r.root, ".codex", "config.toml"), "utf8")).toBe(text);
});

test("init --codex on a bare repo writes a whole file, and refuses to leave the repo", async () => {
  const { symlink } = await import("node:fs/promises");
  const r = await repo();
  await initCodex(r.root);
  const toml = Bun.TOML.parse(await readFile(join(r.root, ".codex", "config.toml"), "utf8")) as Record<string, any>;
  expect(toml.mcp_servers.sgx.startup_timeout_sec).toBe(30);

  const outside = await mkdtemp(join(tmpdir(), "sgx-outside-codex-"));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  const r2 = await repo();
  await symlink(outside, join(r2.root, ".codex"));
  await expect(initCodex(r2.root)).rejects.toThrow("outside");
  expect(await readdir(outside)).toEqual([]);
});

test("mergeCodex detects an existing sgx hook however it was written", () => {
  const self = { command: "/bin/sgx", args: [] };
  const fresh = mergeCodex("", self);
  expect(fresh.changes).toHaveLength(5);
  // Hand-written, differently formatted, but running the same thing: left alone.
  const handWritten = '[mcp_servers.sgx]\ncommand="/bin/sgx"\nargs=["mcp"]\n\n[[hooks.SessionStart.hooks]]\ncommand = "/bin/sgx hook session-start"\n\n[[hooks.PostToolUse.hooks]]\ncommand = "/bin/sgx hook post-edit"\n\n[[hooks.PreToolUse.hooks]]\ncommand = "/bin/sgx hook pre-tool"\n\n[[hooks.PostToolUse.hooks]]\ncommand = "/bin/sgx hook post-tool"\n';
  expect(mergeCodex(handWritten, self).changes).toEqual([]);
  expect(mergeCodex(handWritten, self).toml).toBe(handWritten);
});

test("init --fx writes the shared .mcp.json and an AGENTS.md block, and is idempotent", async () => {
  const r = await repo();
  // Project instructions fx already reads: the merge appends and must not disturb a line of them.
  await writeFile(join(r.root, "AGENTS.md"), "# House rules\n\nRun the tests before pushing.\n");

  const outputs: string[] = [];
  expect(await main(["init", "--fx", "--root", r.root], (t) => outputs.push(t))).toBe(0);
  expect(outputs[0]).toContain(".mcp.json: added mcpServers.sgx → ");
  expect(outputs[0]).toContain("AGENTS.md: added the sgx block");
  expect(outputs[0]).toContain(`note: ${FX_APPROVAL_NOTE}`);

  // The MCP entry is exactly what --claude writes: fx accepts `mcpServers` as an alias of its own `mcp`.
  const mcp = JSON.parse(await readFile(join(r.root, ".mcp.json"), "utf8"));
  expect(mcp.mcpServers.sgx.type).toBe("stdio");
  expect(mcp.mcpServers.sgx.command).toBe(process.execPath);
  expect(mcp.mcpServers.sgx.args.at(-1)).toBe("mcp");

  const agents = await readFile(join(r.root, "AGENTS.md"), "utf8");
  expect(agents).toStartWith("# House rules\n\nRun the tests before pushing.\n");
  expect(agents).toContain(FX_START);
  expect(agents).toContain(ROUTING_LINE);
  // fx has no command hooks, so the block names the two commands that replace them.
  expect(agents).toContain(" map`");
  expect(agents).toContain(" check --file <path>`");
  expect(agents.trimEnd()).toEndWith(FX_END);

  // Running it again adds nothing and rewrites nothing.
  const again: string[] = [];
  expect(await main(["init", "--fx", "--root", r.root], (t) => again.push(t))).toBe(0);
  expect(again[0]).toContain(".mcp.json: unchanged (sgx already configured)");
  expect(again[0]).toContain("AGENTS.md: unchanged (sgx already configured)");
  expect(await readFile(join(r.root, "AGENTS.md"), "utf8")).toBe(agents);
});

test("init --claude --fx share one .mcp.json entry; --fx refuses to leave the repo", async () => {
  const { symlink } = await import("node:fs/promises");
  const r = await repo();
  await main(["init", "--claude", "--fx", "--root", r.root], () => {});
  const mcp = JSON.parse(await readFile(join(r.root, ".mcp.json"), "utf8"));
  expect(Object.keys(mcp.mcpServers)).toEqual(["sgx"]);
  expect(existsSync(join(r.root, ".claude", "settings.json"))).toBe(true);
  expect(existsSync(join(r.root, "AGENTS.md"))).toBe(true);

  const outside = await mkdtemp(join(tmpdir(), "sgx-outside-fx-"));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  const r2 = await repo();
  await symlink(join(outside, "AGENTS.md"), join(r2.root, "AGENTS.md"));
  await expect(initFx(r2.root)).rejects.toThrow("symlink");
  expect(existsSync(join(r2.root, ".mcp.json"))).toBe(false);
  expect(await readdir(outside)).toEqual([]);
});

test("mergeAgents leaves a file that already tells the agent about sgx alone", () => {
  const self = { command: "/bin/sgx", args: [] };
  expect(mergeAgents("", self).changes).toHaveLength(1);
  // Hand-written, differently worded, but already routing to sgx: left alone.
  const handWritten = "# Agents\n\nStart with `sgx map`, then use the MCP tools.\n";
  expect(mergeAgents(handWritten, self)).toEqual({ text: handWritten, changes: [] });
  const marked = `${FX_START}\nmine\n${FX_END}\n`;
  expect(mergeAgents(marked, self)).toEqual({ text: marked, changes: [] });
});

test("init --opencode writes opencode.json and an AGENTS.md block, and is idempotent", async () => {
  const r = await repo();
  // A config opencode already has: the merge adds keys and must not disturb a line of it.
  await writeFile(join(r.root, "opencode.json"), JSON.stringify({ model: "anthropic/claude-sonnet-4-5", mcp: { other: { type: "local", command: ["other-server"] } } }, null, 2));
  await writeFile(join(r.root, "AGENTS.md"), "# House rules\n\nRun the tests before pushing.\n");

  const outputs: string[] = [];
  expect(await main(["init", "--opencode", "--root", r.root], (t) => outputs.push(t))).toBe(0);
  expect(outputs[0]).toContain("opencode.json: added mcp.sgx → ");
  expect(outputs[0]).toContain("AGENTS.md: added the sgx block");
  // No trust step for a local server in opencode.json, so no note.
  expect(outputs[0]).not.toContain("note:");

  const config = JSON.parse(await readFile(join(r.root, "opencode.json"), "utf8"));
  expect(config.model).toBe("anthropic/claude-sonnet-4-5");
  expect(config.mcp.other).toEqual({ type: "local", command: ["other-server"] });
  expect(config.mcp.sgx.type).toBe("local");
  expect(config.mcp.sgx.command).toEqual([process.execPath, expect.stringContaining("cli.ts"), "mcp"]);
  expect(config.mcp.sgx.enabled).toBe(true);
  expect(config.mcp.sgx.timeout).toBe(30_000);

  const agents = await readFile(join(r.root, "AGENTS.md"), "utf8");
  expect(agents).toStartWith("# House rules\n\nRun the tests before pushing.\n");
  expect(agents).toContain(FX_START);
  expect(agents).toContain(ROUTING_LINE);
  expect(agents).toContain(" map`");
  expect(agents).toContain(" check --file <path>`");
  expect(agents.trimEnd()).toEndWith(FX_END);

  // Running it again adds nothing and rewrites nothing.
  const again: string[] = [];
  expect(await main(["init", "--opencode", "--root", r.root], (t) => again.push(t))).toBe(0);
  expect(again[0]).toContain("opencode.json: unchanged (sgx already configured)");
  expect(again[0]).toContain("AGENTS.md: unchanged (sgx already configured)");
  expect(await readFile(join(r.root, "opencode.json"), "utf8")).toBe(JSON.stringify(config, null, 2) + "\n");
  expect(await readFile(join(r.root, "AGENTS.md"), "utf8")).toBe(agents);
});

test("init --opencode shares one AGENTS.md block with --fx, and refuses to leave the repo", async () => {
  const { symlink } = await import("node:fs/promises");
  const r = await repo();
  await main(["init", "--fx", "--opencode", "--root", r.root], () => {});
  const agents = await readFile(join(r.root, "AGENTS.md"), "utf8");
  expect(agents.match(new RegExp(FX_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))).toHaveLength(1);

  const outside = await mkdtemp(join(tmpdir(), "sgx-outside-opencode-"));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  const r2 = await repo();
  await symlink(join(outside, "opencode.json"), join(r2.root, "opencode.json"));
  await expect(initOpencode(r2.root)).rejects.toThrow("symlink");
  expect(existsSync(join(r2.root, "AGENTS.md"))).toBe(false);
  expect(await readdir(outside)).toEqual([]);
});

test("mergeOpencode keeps an existing entry, whatever it says, and rejects a non-object mcp", () => {
  const self = { command: "/bin/sgx", args: [] };
  const existing = { mcp: { sgx: { type: "local", command: ["/custom/sgx", "mcp"] } } };
  expect(mergeOpencode(existing, self)).toEqual([]);
  expect(existing.mcp.sgx.command).toEqual(["/custom/sgx", "mcp"]);
  expect(() => mergeOpencode({ mcp: ["nope"] }, self)).toThrow("mcp is not an object");
});

test("init --sync-sources adds the one hook that reaches the network, and only when asked", async () => {
  const r = await repo();
  // Without the flag: the wiring stays offline.
  await main(["init", "--claude", "--codex", "--fx", "--opencode", "--root", r.root], () => {});
  const settings = JSON.parse(await readFile(join(r.root, ".claude", "settings.json"), "utf8"));
  expect(settings.hooks.SessionStart).toHaveLength(1);
  expect(await readFile(join(r.root, ".codex", "config.toml"), "utf8")).not.toContain("source sync");
  expect(await readFile(join(r.root, "AGENTS.md"), "utf8")).not.toContain("source sync");

  const r2 = await repo();
  const outputs: string[] = [];
  expect(await main(["init", "--claude", "--codex", "--fx", "--opencode", "--sync-sources", "--root", r2.root], (t) => outputs.push(t))).toBe(0);
  const settings2 = JSON.parse(await readFile(join(r2.root, ".claude", "settings.json"), "utf8"));
  expect(settings2.hooks.SessionStart).toHaveLength(2);
  const sync = settings2.hooks.SessionStart[1].hooks[0].command;
  // Bounded and quiet: a session start must not wait on a slow host, or talk when nothing changed.
  expect(sync).toContain("source sync --stale --quiet --deadline 10");
  expect(await readFile(join(r2.root, ".codex", "config.toml"), "utf8")).toContain("source sync --stale --quiet --deadline 10");
  expect(await readFile(join(r2.root, "AGENTS.md"), "utf8")).toContain("source sync --stale --quiet --deadline 10");

  // Idempotent: a second run with the flag adds nothing.
  const again: string[] = [];
  await main(["init", "--claude", "--codex", "--fx", "--opencode", "--sync-sources", "--root", r2.root], (t) => again.push(t));
  expect(again[0]).toContain(".claude/settings.json: unchanged");
  expect(JSON.parse(await readFile(join(r2.root, ".claude", "settings.json"), "utf8")).hooks.SessionStart).toHaveLength(2);
});

test("init --global wires all four agents under HOME with --git-only hooks, and is idempotent", async () => {
  const home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));

  const first = await initGlobal({ home, mode: "classic" });
  expect(first.map((r) => r.file)).toEqual([
    "~/.claude.json",
    "~/.claude/settings.json",
    "~/.codex/config.toml",
    "~/.fx/mcp.json",
    "~/.fx/AGENTS.md",
    "~/.config/opencode/opencode.json",
    "~/.config/opencode/AGENTS.md",
    "~/.config/opencode/plugins/sgx.js",
  ]);
  expect(first.every((r) => r.changes.length > 0)).toBe(true);

  const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
  expect(settings.hooks.SessionStart[0].hooks[0].command).toMatch(/hook session-start --git-only$/);
  expect(settings.hooks.PostToolUse[0].hooks[0].command).toMatch(/hook post-edit --git-only$/);
  // User-scope MCP lives in ~/.claude.json, not in settings.json.
  const mcp = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
  expect(mcp.mcpServers.sgx.args.at(-1)).toBe("mcp");
  const toml = await readFile(join(home, ".codex", "config.toml"), "utf8");
  expect(toml).toContain("[mcp_servers.sgx]");
  expect(toml).toContain("hook session-start --git-only");
  expect(await readFile(join(home, ".fx", "AGENTS.md"), "utf8")).toContain(FX_START);
  const opencode = JSON.parse(await readFile(join(home, ".config", "opencode", "opencode.json"), "utf8"));
  expect(opencode.mcp.sgx.command.at(-1)).toBe("mcp");
  expect(await readFile(join(home, ".config", "opencode", "AGENTS.md"), "utf8")).toContain(FX_START);

  const again = await initGlobal({ home, mode: "classic" });
  expect(again.flatMap((r) => r.changes)).toEqual([]);
});

test("init --global installs the sgx plugin, which carries the hooks instead of settings.json", async () => {
  const home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  // Hooks an earlier `init --global` put in settings.json move into the plugin.
  await initGlobal({ home, claude: true, claudeCli: () => null });
  const calls: string[][] = [];
  let installed = false;
  const cli: ClaudeCli = (args) => {
    calls.push(args);
    if (args[1] !== "install") return { ok: true, output: "added" };
    const out = installed ? "already installed" : "installed";
    installed = true;
    return { ok: true, output: out };
  };

  const first = await initGlobal({ home, claude: true, mode: "auto", syncSources: true, claudeCli: cli });
  const repo = resolve(import.meta.dir, "../..");
  expect(calls).toEqual([["plugin", "marketplace", "add", repo], ["plugin", "install", MOD_PLUGIN, "--scope", "user"]]);
  expect(first.find((r) => r.file === `claude plugin ${MOD_PLUGIN}`)!.changes[0]).toContain("installed the sgx plugin");
  expect(first.find((r) => r.file === "~/.claude/settings.json")!.changes[0]).toMatch(/^removed \d+ sgx hooks: the sgx plugin runs them now$/);
  expect(JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8")).hooks).toEqual({});
  expect(JSON.parse(await readFile(join(home, ".sgx", "plugin.json"), "utf8"))).toEqual({ wiring: "auto", syncSources: true });
  expect(await readFile(join(home, ".sgx", "plugin-command"), "utf8")).toMatch(/sgx|cli\.ts/);

  const again = await initGlobal({ home, claude: true, mode: "auto", syncSources: true, claudeCli: cli });
  expect(again.filter((r) => r.file !== "~/.sgx").flatMap((r) => r.changes)).toEqual([]);

  // `eject --global` takes the plugin back out with what was recorded for it.
  const out = await ejectGlobal({ home, claude: true, claudeCli: cli });
  expect(out.find((r) => r.file === `claude plugin ${MOD_PLUGIN}`)!.changes).toContain(`uninstalled ${MOD_PLUGIN}`);
  expect(calls.at(-2)).toEqual(["plugin", "uninstall", MOD_PLUGIN, "--scope", "user"]);
  expect(existsSync(join(home, ".sgx", "plugin.json"))).toBe(false);

  // No `claude` on PATH, or no checkout: the hooks fall back to settings.json.
  expect(installMod(() => null).result.changes[0]).toContain(`claude plugin install ${MOD_PLUGIN}`);
  expect(installMod(cli, null).installed).toBe(false);
});

test("the plugin's hooks.json lists every sgx hook, and each decides its mode per repository", async () => {
  expect(JSON.parse(await readFile(resolve(import.meta.dir, "../../mod/hooks/hooks.json"), "utf8"))).toEqual(pluginHooksJson());
  const r = await repo();
  expect(pluginPlan(r.root, "pre-tool", {})).toBeNull(); // push: no guard
  expect(pluginPlan(r.root, "pre-tool", { wiring: "auto" })).toEqual({ auto: true, transparent: false });
  expect(pluginPlan(r.root, "post-edit", { wiring: "auto" })).toEqual({ auto: false, transparent: false });
  expect(pluginPlan(r.root, "session-start", { wiring: "auto" })).toEqual({ auto: true, transparent: false });
  expect(pluginPlan(r.root, "session-start", {})).toEqual({ auto: false, transparent: true });
  expect(pluginPlan(r.root, "post-tool", { wiring: "auto" })).toBeNull(); // trace is classic-only
  expect(pluginPlan(r.root, "source-sync", {})).toBeNull();
  expect(pluginPlan(r.root, "source-sync", { syncSources: true })).not.toBeNull();
  // A repository wired by `sgx init --claude` runs its own hooks; the plugin's twins stay silent.
  await initClaude(r.root, { mode: "push" });
  expect(pluginPlan(r.root, "session-start", {})).toBeNull();
  expect(pluginPlan(r.root, "pre-tool", { wiring: "classic" })).not.toBeNull();
});

test("init --global --codex writes only Codex's config, and a malformed file aborts with nothing written", async () => {
  const home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));

  const only = await initGlobal({ home, codex: true });
  expect(only.map((r) => r.file)).toEqual(["~/.codex/config.toml"]);
  expect(existsSync(join(home, ".claude.json"))).toBe(false);
  expect(existsSync(join(home, ".fx"))).toBe(false);
  expect(existsSync(join(home, ".config", "opencode"))).toBe(false);

  await writeFile(join(home, ".claude.json"), "{ not json");
  await expect(initGlobal({ home, claude: true })).rejects.toThrow(/~\/\.claude\.json is not valid JSON/);
  expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
});

test("init --global --opencode writes only opencode's config", async () => {
  const home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));

  const only = await initGlobal({ home, opencode: true });
  expect(only.map((r) => r.file)).toEqual(["~/.config/opencode/opencode.json", "~/.config/opencode/AGENTS.md", "~/.config/opencode/plugins/sgx.js"]);
  // The guard for opencode is a plugin: it asks `sgx guard` and throws on a deny.
  const plugin = await readFile(join(home, ".config", "opencode", "plugins", "sgx.js"), "utf8");
  expect(plugin).toContain('"tool.execute.before"');
  expect(plugin).toContain('run(["guard"]');
  expect(existsSync(join(home, ".claude.json"))).toBe(false);
  expect(existsSync(join(home, ".codex"))).toBe(false);
  expect(existsSync(join(home, ".fx"))).toBe(false);
  const config = JSON.parse(await readFile(join(home, ".config", "opencode", "opencode.json"), "utf8"));
  expect(config.mcp.sgx.type).toBe("local");
});

test("a --git-only hook stays silent outside a git repository and still runs inside one", async () => {
  const bare = await mkdtemp(join(tmpdir(), "sgx-nogit-"));
  cleanups.push(() => rm(bare, { recursive: true, force: true }));
  const skipped = await runHook(bare, "session-start", { source: "startup" }, ["--git-only"]);
  expect(skipped).toEqual({ stdout: "", code: 0 });
  expect(existsSync(join(bare, ".sgx"))).toBe(false);

  const r = await repo();
  const served = await runHook(r.root, "session-start", { source: "startup" }, ["--git-only"]);
  expect(served.code).toBe(0);
  expect(served.stdout).toContain(ROUTING_LINE);
});

test("sessionReads: one tally per session, a twin hook's copy of a call counted once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sgx-reads-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const first = sessionReads(dir, "s1", "call-1");
  first.add("src/a.ts", 200);
  // The project and user hooks both see call-1: the twin does not count its own read again.
  expect(sessionReads(dir, "s1", "call-1").seen("src/a.ts")).toBe(0);
  sessionReads(dir, "s1", "call-1").add("src/a.ts", 200);
  expect(sessionReads(dir, "s1", "call-2").seen("src/a.ts")).toBe(200);
  expect(sessionReads(dir, "s2", "call-2").seen("src/a.ts")).toBe(0);
  // An edit starts the file's tally over; other files keep theirs.
  sessionReads(dir, "s1", "call-3").add("src/b.ts", 100);
  forgetReads(dir, "s1", "src/a.ts");
  expect(sessionReads(dir, "s1", "call-4").seen("src/a.ts")).toBe(0);
  expect(sessionReads(dir, "s1", "call-4").seen("src/b.ts")).toBe(100);
});

test("session-start: routing and learned guidance for clients without MCP instructions, not twice under Claude Code", async () => {
  const r = await repo();
  await mkdir(join(r.root, ".sgx"), { recursive: true });
  await writeFile(join(r.root, ".sgx", "instructions.md"), "Learned in this repository:\n\n- Do not grep this repository.\n");
  expect((await runHook(r.root, "session-start", { session_id: "g1", source: "startup" })).stdout).toContain("Do not grep this repository.");
  // Claude Code gets the same block in the MCP server instructions.
  const cc = await runHook(r.root, "session-start", { session_id: "g2", source: "startup" }, [], { CLAUDE_PROJECT_DIR: r.root });
  expect(cc.stdout).toContain("repo map");
  expect(cc.stdout).not.toContain("Do not grep this repository.");
  // The routing lines are in the MCP server instructions too.
  expect(cc.stdout).not.toContain(ROUTING_LINE);
  expect(cc.stdout.startsWith("repo map")).toBe(true);
});

test("session-start: a database locked by the MCP server's indexing still yields the map", async () => {
  const r = await repo();
  await main(["index", "--root", r.root], () => {});
  // The MCP server's first index holds the write lock while the session starts.
  const { Database } = await import("bun:sqlite");
  const other = new Database(join(r.root, ".sgx", "graph.db"));
  other.run("BEGIN IMMEDIATE");
  try {
    await writeFile(join(r.root, "src", "added.ts"), "export const added = 1;\n");
    const out = await runHook(r.root, "session-start", { session_id: "lock1", source: "startup" });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("repo map");
  } finally {
    other.run("ROLLBACK");
    other.close();
  }
}, 20_000);

test("init --claude with no mode flag wires push mode — no guard, no MCP entry — and --auto adds the guard", async () => {
  const r = await repo();
  await main(["init", "--claude", "--classic", "--root", r.root], () => {});
  // `--classic` was remembered in sgx.json; forgetting it makes the next flagless init the default, push.
  expect(JSON.parse(await readFile(join(r.root, "sgx.json"), "utf8")).wiring).toBe("classic");
  await writeFile(join(r.root, "sgx.json"), "{}\n");
  const out: string[] = [];
  await main(["init", "--claude", "--root", r.root], (t) => out.push(t));
  expect(out[0]).toContain("removed mcpServers.sgx");
  expect(out[0]).toContain("switched to transparent mode");
  const pushed = await readFile(join(r.root, ".claude", "settings.json"), "utf8");
  expect(pushed).toContain("hook pre-edit");
  expect(pushed).toContain("hook post-read");
  expect(pushed).not.toContain("hook pre-tool");
  await main(["init", "--claude", "--auto", "--root", r.root], () => {});
  expect(await readFile(join(r.root, ".claude", "settings.json"), "utf8")).toContain("hook pre-tool --auto");
  // The flag is remembered: a later init with no flag repeats auto, and sgx.json says so.
  expect(JSON.parse(await readFile(join(r.root, "sgx.json"), "utf8")).wiring).toBe("auto");
  await main(["init", "--claude", "--reset", "--root", r.root], () => {});
  expect(await readFile(join(r.root, ".claude", "settings.json"), "utf8")).toContain("hook pre-tool --auto");
  expect(JSON.parse(await readFile(join(r.root, ".mcp.json"), "utf8")).mcpServers.sgx).toBeUndefined();
  // fx has no hooks and reads the same .mcp.json: with its block in AGENTS.md, the entry stays.
  const fx = await repo();
  await main(["init", "--claude", "--classic", "--fx", "--root", fx.root], () => {});
  await main(["init", "--claude", "--root", fx.root], () => {});
  expect(JSON.parse(await readFile(join(fx.root, ".mcp.json"), "utf8")).mcpServers.sgx).toBeDefined();
});

test("init --global by default: Claude Code gets the push hooks, no guard and no sgx MCP server; --auto adds the guard", async () => {
  const home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await initGlobal({ home, mode: "classic", claude: true });
  const results = await initGlobal({ home, claude: true });
  expect(results.find((r) => r.file === "~/.claude.json")!.changes[0]).toContain("removed mcpServers.sgx");
  const settings = await readFile(join(home, ".claude", "settings.json"), "utf8");
  expect(settings).toContain("hook pre-edit --git-only");
  expect(settings).not.toContain("hook pre-tool");
  await initGlobal({ home, claude: true, mode: "auto" });
  const auto = await readFile(join(home, ".claude", "settings.json"), "utf8");
  expect(auto).toContain("hook pre-tool --git-only --auto");
  expect(auto).toContain("hook prompt --git-only --auto");
});
