import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { main } from "../cli.ts";
import { FX_END, FX_START } from "./fx.ts";
import { initGlobal } from "./global.ts";
import { stripAgentsBlock, stripClaudeHooks, stripCodex, stripServer } from "./reset.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function repo(): Promise<TempRepo> {
  const r = await fixtureWithHistory();
  cleanups.push(() => r.cleanup());
  return r;
}

test("the strips take out sgx's entries and nothing else", () => {
  const settings = {
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "/old/sgx hook pre-tool" }, { type: "command", command: "lint-hook" }] },
        { matcher: "Read", hooks: [{ type: "command", command: "bun /x/src/cli.ts hook pre-tool" }] },
      ],
      Stop: [{ hooks: [{ type: "command", command: "notify" }] }],
    },
  };
  expect(stripClaudeHooks(settings)).toBe(2);
  expect(settings.hooks).toEqual({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "lint-hook" }] }], Stop: [{ hooks: [{ type: "command", command: "notify" }] }] });

  const mcp: { mcpServers: Record<string, unknown> } = { mcpServers: { sgx: { command: "/old/sgx" }, other: { command: "x" } } };
  expect(stripServer(mcp)).toBe(1);
  expect(mcp.mcpServers).toEqual({ other: { command: "x" } });

  const agents = stripAgentsBlock(`# Notes\n\n${FX_START}\nsgx things\n${FX_END}\n\nMore notes\n`);
  expect(agents).toEqual({ text: "# Notes\n\nMore notes\n", removed: 1 });

  const toml = [
    'model = "gpt"',
    "",
    "[mcp_servers.sgx]",
    'command = "/old/sgx"',
    "",
    "[mcp_servers.other]",
    'command = "x"',
    "",
    "[[hooks.SessionStart]]",
    'matcher = "startup"',
    "",
    "[[hooks.SessionStart.hooks]]",
    'command = "/old/sgx hook session-start"',
    "",
    "[[hooks.Stop]]",
    "",
    "[[hooks.Stop.hooks]]",
    'command = "notify"',
  ].join("\n");
  const codex = stripCodex(toml);
  expect(codex.removed).toBe(2);
  expect(codex.toml).toContain("[mcp_servers.other]");
  expect(codex.toml).toContain('command = "notify"');
  expect(codex.toml).not.toContain("/old/sgx");
});

test("init --claude --reset rewrites stale sgx hooks fresh, and leaves other hooks alone", async () => {
  const r = await repo();
  await writeFile(
    join(r.root, ".mcp.json"),
    JSON.stringify({ mcpServers: { sgx: { command: "/moved/sgx", args: ["mcp"] } } }),
  );
  await Bun.write(
    join(r.root, ".claude", "settings.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/moved/sgx hook pre-tool" }] }], Stop: [{ hooks: [{ type: "command", command: "notify" }] }] } }),
  );
  // Without --reset the stale command stays: init never overwrites an sgx entry.
  // Push mode, the default, takes a guard hook out even when it is someone else's stale one: it is
  // still sgx's guard, and the mode exists to refuse nothing.
  const out0: string[] = [];
  await main(["init", "--claude", "--root", r.root], (t) => out0.push(t));
  expect(out0[0]).toContain("removed the guard");
  expect(await readFile(join(r.root, ".claude", "settings.json"), "utf8")).not.toContain("/moved/sgx hook pre-tool");

  const out: string[] = [];
  expect(await main(["init", "--claude", "--reset", "--root", r.root], (t) => out.push(t))).toBe(0);
  expect(out[0]).toContain("reset: removed");
  const text = await readFile(join(r.root, ".claude", "settings.json"), "utf8");
  expect(text).not.toContain("/moved/sgx");
  // Push mode, the default, installs no guard: the stale pre-tool hook is gone and not replaced.
  expect(text).not.toContain("hook pre-tool");
  expect(text).toContain("hook pre-edit");
  expect(text).toContain('"notify"');
  expect(JSON.parse(await readFile(join(r.root, ".mcp.json"), "utf8")).mcpServers.sgx).toBeUndefined();
});

test("init --global --reset rewrites every agent's sgx wiring under HOME", async () => {
  const home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await initGlobal({ home, mode: "classic" });
  // Simulate a moved checkout: every sgx command now points somewhere stale.
  for (const f of [".claude/settings.json", ".codex/config.toml", ".fx/mcp.json", ".config/opencode/opencode.json"]) {
    const path = join(home, f);
    await writeFile(path, (await readFile(path, "utf8")).replaceAll(process.execPath, "/moved/bun"));
  }
  const results = await initGlobal({ home, reset: true });
  for (const r of results.filter((x) => !x.file.endsWith("sgx.js"))) expect(r.changes.join("\n")).toContain("reset: removed");
  for (const f of [".claude/settings.json", ".codex/config.toml", ".fx/mcp.json", ".config/opencode/opencode.json"]) {
    expect(await readFile(join(home, f), "utf8")).not.toContain("/moved/bun");
  }
  // Claude Code comes back in auto mode, with no MCP server; the others as they are wired.
  // The default wiring is push: transparent hooks, no guard.
  expect(await readFile(join(home, ".claude", "settings.json"), "utf8")).toContain("hook pre-edit --git-only");
  expect(JSON.parse(await readFile(join(home, ".claude.json"), "utf8")).mcpServers?.sgx).toBeUndefined();
  expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toContain("[mcp_servers.sgx]");
});
