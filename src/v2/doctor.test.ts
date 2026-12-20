import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openGraph } from "../db/graph.ts";
import { EXTRACTOR_VERSION } from "../index/indexer.ts";
import { SEARCH_VERSION } from "../search/index.ts";
import { entry, installedBuild, publishRuntime, runtimeStatus } from "./runtime.ts";
import { sessionWarning } from "./session-health.ts";
import { doctor, renderDoctor } from "./doctor.ts";
import { mergeClaudeSettings, mergeCodexToml, mergeMcpJson } from "./init.ts";

const configBefore = process.env.SGX_CONFIG_DIR;
let home: string;
function checkout() {
  home = mkdtempSync(join(tmpdir(), "sgx-doctor-"));
  process.env.SGX_CONFIG_DIR = home;
  const root = join(home, "example project");
  mkdirSync(root);
  return root;
}
function write(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}
afterEach(() => {
  process.env.SGX_CONFIG_DIR = configBefore;
  rmSync(home, { recursive: true, force: true });
});

test("doctor combines global and project scopes without writing an index or exposing settings", () => {
  const root = checkout();
  const self = { command: "sgx", args: [] };
  write(join(home, ".claude.json"), JSON.stringify(mergeMcpJson({ token: "never-print-me" }, self).mcp));
  write(join(root, ".claude/settings.local.json"), JSON.stringify(mergeClaudeSettings({}, self).settings));
  write(join(home, ".codex/config.toml"), mergeCodexToml("", self).toml);
  write(join(root, ".codex/config.toml"), 'secret = "never-print-me');
  const before = readdirSync(home, { recursive: true });
  const d = doctor(root, home);
  expect(d.enabled).toBe(true);
  expect(d.hosts[0]).toMatchObject({ global: { mcp: true }, project: { mcp: false }, missing: [] });
  expect(d.hosts[1]).toMatchObject({ global: { mcp: true }, missing: [] });
  expect(d.errors).toEqual([".codex/config.toml"]);
  expect(d.index.status).toBe("missing");
  expect(JSON.stringify(d) + renderDoctor(d)).not.toContain("never-print-me");
  expect(readdirSync(home, { recursive: true })).toEqual(before);
  expect(d.hosts.map((h) => h.command)).toEqual([false, false]);
  expect(renderDoctor(d)).toContain("/sgx missing");
  expect(renderDoctor(d)).toContain("$sgx missing");
  write(join(home, ".claude/commands/sgx.md"), "x");
  write(join(root, ".agents/skills/sgx/SKILL.md"), "x");
  expect(doctor(root, home).hosts.map((h) => h.command)).toEqual([true, true]);
});

test("disabled projects report no tools even with host settings, malformed lists stay private", () => {
  const root = checkout();
  write(join(home, "config.json"), JSON.stringify({ enabled: [] }));
  write(join(root, ".codex/config.toml"), mergeCodexToml("", { command: "bunx", args: ["sgx.sh"] }).toml);
  const d = doctor(root, home);
  expect(d.enabled).toBe(false);
  expect(d.hosts[1]).toMatchObject({ tools: [], project: { mcp: true }, missing: [] });
  expect(renderDoctor(d)).toContain("sgx enable .");
  write(join(home, "config.json"), "sensitive-invalid-value");
  const broken = doctor(root, home);
  expect(broken.enabledMode).toBe("invalid");
  expect(renderDoctor(broken)).not.toContain("sensitive-invalid-value");
});

test("doctor detects stale files and incompatible versions without migrating or changing the index", () => {
  const root = checkout();
  write(join(root, "test.ts"), "abc");
  const graph = openGraph(root);
  try {
    graph.setMeta("epoch", "1");
    graph.setMeta("search_version", SEARCH_VERSION);
    graph.setMeta("extractor", EXTRACTOR_VERSION);
    graph.stmt("INSERT INTO files(path, size, mtime_ms) VALUES ('test.ts', 3, ?)").run(statSync(join(root, "test.ts")).mtimeMs);
    expect(doctor(root, home).index.status).toBe("current");
    write(join(root, "test.ts"), "abcd");
    expect(doctor(root, home).index).toMatchObject({ status: "stale", changed: 1 });
    graph.setMeta("schema_version", "1");
    expect(doctor(root, home).index.status).toBe("outdated");
    expect(graph.getMeta("schema_version")).toBe("1");
  } finally {
    graph.close();
  }
  const files = readdirSync(root, { recursive: true }).sort();
  expect(doctor(root, home).index.status).toBe("outdated");
  expect(readdirSync(root, { recursive: true }).sort()).toEqual(files);
});

// Keep real cwd and liveness checks. Simulate two agent processes and a shell running the hook.
function withAgents(servers: string, check: () => void) {
  const path = process.env.PATH;
  const ps = join(home, "ps");
  const rows = ["101 1 /bin/codex", "102 1 claude", "103 1 claude", ...servers.split("\n")];
  write(ps, "#!/bin/sh\ncat <<'EOF'\n" + rows.map(row => row.replace(/^(\d+ \d+) /, "$1 Sat Jan  1 00:00:00 2000 ")).join("\n") + "\nEOF\n");
  chmodSync(ps, 0o755);
  process.env.PATH = home + ":" + path;
  try { check(); } finally { process.env.PATH = path; }
}

test("a fresh Claude hook stays quiet about older Codex connections in its checkout", async () => {
  const root = checkout();
  const graph = openGraph(root);
  graph.setMeta("epoch", "1");
  graph.setMeta("search_version", SEARCH_VERSION);
  graph.setMeta("extractor", EXTRACTOR_VERSION);
  const old = Bun.spawn(["sleep", "30"], { cwd: root });
  try {
    const server = `${old.pid} 101 bun ${entry} mcp`;
    const start = (session_id: string) => sessionWarning(graph, { session_id, hook_event_name: "SessionStart" });
    withAgents(`${server}\n${process.ppid} 102 /bin/sh`, () => {
      expect(start("fresh-claude")).toBe("");
      const status = runtimeStatus(root);
      expect(status.older).toEqual([old.pid]);
      expect(status.warnings.join(" ")).toContain("Codex");
      expect(status.warnings.join(" ")).not.toContain("Claude");
    });
    withAgents(server, () => expect(start("unknown")).toBe(""));
    withAgents(`${old.pid} 102 bun ${entry} mcp\n${process.ppid} 103 /bin/sh`, () => {
      expect(start("other-claude")).toBe("");
    });
    withAgents(`${old.pid} 102 bun ${entry} mcp\n${process.ppid} 102 /bin/sh`, () => {
      expect(start("older-claude")).toContain("Reconnect SGX in this Claude Code session");
    });
    withAgents(`${server}\n${process.ppid} 101 /bin/sh`, () => {
      expect(start("older-codex")).toContain("Codex");
    });
  } finally {
    old.kill();
    await old.exited;
    graph.close();
  }
});

test("runtime warnings reach doctor and the hook once per session and clear on recovery", () => {
  const root = checkout();
  const graph = openGraph(root);
  graph.setMeta("epoch", "1");
  const event = { session_id: "abc", hook_event_name: "SessionStart" };
  const warning = "SGX could not load new tools.";
  try {
    const build = installedBuild().id;
    publishRuntime(root, { build: "old", warning: "" });
    expect(runtimeStatus(root).warnings.join(" ")).toContain("waiting");
    withAgents(`${process.pid} 102 bun\n${process.ppid} 102 /bin/sh`, () => {
      expect(sessionWarning(graph, { ...event, session_id: "auto-reloading" })).toBe("");
    });
    publishRuntime(root, { build: "old", warning });
    expect(renderDoctor(doctor(root, home))).toContain(warning);
    withAgents(`${process.pid} 102 bun\n${process.ppid} 103 /bin/sh`, () => {
      expect(sessionWarning(graph, { ...event, session_id: "another-claude" })).toBe("");
    });
    withAgents(`${process.pid} 102 bun\n${process.ppid} 102 /bin/sh`, () => {
      expect(sessionWarning(graph, event)).toContain(warning);
      expect(sessionWarning(graph, event, Date.now() + 70_000)).toBe("");
      expect(sessionWarning(graph, { ...event, session_id: "other" })).toContain(warning);
    });
    publishRuntime(root, { build, warning: "" });
    expect(runtimeStatus(root).warnings).toEqual([]);
    publishRuntime(root, null);
    expect(runtimeStatus(root).managed).toBe(0);
  } finally {
    graph.close();
  }
});
