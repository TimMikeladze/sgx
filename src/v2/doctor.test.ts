import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openGraph } from "../db/graph.ts";
import { EXTRACTOR_VERSION } from "../index/indexer.ts";
import { SEARCH_VERSION } from "../search/index.ts";
import { installedBuild, publishRuntime, runtimeStatus } from "./runtime.ts";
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
    publishRuntime(root, { build: "old", warning });
    expect(renderDoctor(doctor(root, home))).toContain(warning);
    expect(sessionWarning(graph, event)).toContain(warning);
    expect(sessionWarning(graph, event, Date.now() + 70_000)).toBe("");
    expect(sessionWarning(graph, { ...event, session_id: "other" })).toContain(warning);
    publishRuntime(root, { build, warning: "" });
    expect(runtimeStatus(root).warnings).toEqual([]);
    publishRuntime(root, null);
    expect(runtimeStatus(root).managed).toBe(0);
  } finally {
    graph.close();
  }
});
