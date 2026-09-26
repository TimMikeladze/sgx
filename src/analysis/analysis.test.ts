import { afterEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { main } from "../cli.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { gitShowMany } from "../git/git.ts";
import { indexRepo } from "../index/indexer.ts";
import { copyFixture, fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { check, renderCheck, stronglyConnected, type CheckResult } from "./check.ts";
import { parseDiff } from "./diff.ts";
import { hotspots } from "./hotspots.ts";
import { impact, resolveTargets } from "./impact.ts";
import { testsFor } from "./tests.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function open(repo: TempRepo): Promise<Graph> {
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await indexRepo(graph);
  return graph;
}

async function committed(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await fixtureWithHistory();
  return { repo, graph: await open(repo) };
}

async function edit(repo: TempRepo, path: string, from: string, to: string): Promise<void> {
  const file = join(repo.root, path);
  const text = await Bun.file(file).text();
  expect(text).toContain(from);
  await Bun.write(file, text.replace(from, to));
}

const line = (r: CheckResult, rule: string, needle = "") => r.findings.find((f) => f.rule === rule && (f.message + f.path).includes(needle));

async function fresh(graph: Graph): Promise<void> {
  await indexRepo(graph);
}

test("check --all on the clean fixture: the cycle and the dead exports, nothing else", async () => {
  const { graph } = await committed();
  const r = await check(graph, { mode: "all" });
  expect(r.counts.error).toBe(0);
  const cycles = r.findings.filter((f) => f.rule === "cycle");
  expect(cycles.map((f) => f.message)).toEqual(["import cycle src/core/a.ts -> src/core/b.ts -> src/core/a.ts"]);
  const dead = r.findings.filter((f) => f.rule === "dead-export").map((f) => `${f.path}:${f.message.split(" ")[1]}`);
  expect(dead).toContain("src/util/format.ts:unusedHelper");
  expect(dead).not.toContain("src/util/format.ts:formatName");
  expect(dead).not.toContain("src/auth/login.ts:login");
  expect(r.findings.filter((f) => f.rule === "rule")).toEqual([]);
  expect(r.findings.filter((f) => f.rule === "signature-changed" || f.rule === "untested")).toEqual([]);
});

test("check: a changed signature lists its stale callers; a removed-but-used export is an error", async () => {
  const { repo, graph } = await committed();
  await edit(repo, "src/auth/login.ts", "login(user: User, opts: LoginOpts = {}): Session", "login(user: User, opts: LoginOpts, extra: string): Session");
  await edit(repo, "src/auth/login.ts", "export function validate", "function validate");
  await fresh(graph);
  const r = await check(graph);
  const sig = line(r, "signature-changed", "login")!;
  expect(sig.severity).toBe("warn");
  expect(sig.path).toBe("src/auth/login.ts");
  expect(sig.message).toContain("2 call sites in unchanged files: src/cli.ts:5, tests/login.ts:4");
  expect(sig.message).toContain("was login(user: User, opts: LoginOpts = {}): Session");
  const removed = line(r, "removed-export", "validate")!;
  expect(removed.severity).toBe("error");
  expect(removed.message).toBe("validate is no longer exported but still used by tests/login.ts:1");
  expect(r.counts).toEqual({ error: 1, warn: 1, info: 0 });
  expect(renderCheck(r).split("\n")[0]).toMatch(/^error removed-export src\/auth\/login\.ts:9 validate /);

  // --file restricts the change set to one file and reports the same
  const one = await check(graph, { file: "src/auth/login.ts" });
  expect(one.findings.map((f) => f.rule)).toEqual(["removed-export", "signature-changed"]);
  const other = await check(graph, { file: "src/util/format.ts" });
  expect(other.findings).toEqual([]);
});

test("check: a call site in a file that was updated too is not stale", async () => {
  const { repo, graph } = await committed();
  await edit(repo, "src/auth/login.ts", "login(user: User, opts: LoginOpts = {}): Session", "login(user: User, opts: LoginOpts, extra: string): Session");
  await edit(repo, "src/cli.ts", "login({ id: 1, name })", 'login({ id: 1, name }, {}, "x")');
  await edit(repo, "tests/login.ts", 'login({ id: 1, name: "Ada" })', 'login({ id: 1, name: "Ada" }, {}, "x")');
  await fresh(graph);
  expect((await check(graph)).findings.filter((f) => f.severity !== "info")).toEqual([]);
});

test("check: a deleted file's exports still imported are errors", async () => {
  const { repo, graph } = await committed();
  await rm(join(repo.root, "src/util/format.ts"));
  await fresh(graph);
  const r = await check(graph);
  const removed = r.findings.filter((f) => f.rule === "removed-export");
  expect(removed.map((f) => f.message)).toEqual(["formatName is gone (file deleted) but still used by src/auth/login.ts:5, src/ui/Button.tsx:1"]);
  expect(r.counts.error).toBe(1);
});

test("check: import cycles that touch a changed file, and architecture rules", async () => {
  const { repo, graph } = await committed();
  expect((await check(graph)).findings).toEqual([]);
  await edit(repo, "src/core/a.ts", "export function ping", "// touched\nexport function ping");
  await repo.write("src/core/c.ts", 'import { Button } from "../ui/Button.tsx";\nexport const c = Button;\n');
  await fresh(graph);
  const r = await check(graph);
  expect(line(r, "cycle")!.message).toBe("import cycle src/core/a.ts -> src/core/b.ts -> src/core/a.ts");
  const rule = line(r, "rule")!;
  expect(rule.severity).toBe("warn");
  expect(rule.path).toBe("src/core/c.ts");
  expect(rule.line).toBe(1);
  expect(rule.message).toBe("core-no-ui: src/core/c.ts imports src/ui/Button.tsx");
  // the cycle is not reported when no changed file is part of it
  const only = await check(graph, { file: "src/core/c.ts" });
  expect(only.findings.some((f) => f.rule === "cycle")).toBe(false);
});

test("check: a changed exported symbol no test reaches is info", async () => {
  const { repo, graph } = await committed();
  await edit(repo, "src/util/format.ts", "return value * 2;", "return value * 3;");
  await fresh(graph);
  const r = await check(graph);
  expect(r.findings.map((f) => `${f.severity} ${f.rule} ${f.path}`)).toEqual(["info untested src/util/format.ts"]);
  expect(r.findings[0]!.message).toContain("unusedHelper");
  expect(r.counts.error).toBe(0);
});

test("check is silent-clean on an unchanged repo and its output is deterministic", async () => {
  const { graph } = await committed();
  const a = await check(graph, { mode: "all" });
  const b = await check(graph, { mode: "all" });
  expect(renderCheck(a)).toBe(renderCheck(b));
  const clean = await check(graph);
  expect(clean.findings).toEqual([]);
  expect(renderCheck(clean)).toBe("check ok · 0 changed files · no findings");
});

test("impact: known callers with confidences, tests and co-change", async () => {
  const { graph } = await committed();
  const t = resolveTargets(graph, ["src/auth/login.ts#login"]);
  if ("error" in t) throw new Error(t.error);
  const r = impact(graph, t.symbols);
  expect(r.callers.map((c) => `${c.depth} ${c.kind} ${c.path} ${c.via}`)).toEqual([
    "1 module src/cli.ts imports",
    "1 function src/cli.ts calls",
    "1 module src/index.ts imports",
    "1 module tests/login.ts imports",
    "1 function tests/login.ts calls",
  ]);
  expect(r.tests).toEqual(["tests/login.ts"]);
  expect(r.cochange).toEqual([{ path: "src/auth/store.ts", support: 1, count: 4 }]);
  expect(r.summary).toBe("2 callers in 3 files · 1 test · 1 co-change partner");

  // transitive: validate's caller login is inferred at 0.9, main one hop further
  const v = resolveTargets(graph, ["validate"]);
  if ("error" in v) throw new Error(v.error);
  const deep = impact(graph, v.symbols, 3);
  expect(deep.callers.find((c) => c.qualname === "login")).toMatchObject({ depth: 1, confidence: 0.9, via: "calls" });
  expect(deep.callers.find((c) => c.qualname === "main")).toMatchObject({ depth: 2, confidence: 0.9 });
  expect(impact(graph, v.symbols, 1).callers.some((c) => c.qualname === "main")).toBe(false);
});

test("impact and tests: targets by file, ambiguity and unknown names", async () => {
  const { graph } = await committed();
  expect("error" in resolveTargets(graph, ["nope"])).toBe(true);
  const both = resolveTargets(graph, ["src/util/format.ts"]);
  if ("error" in both) throw new Error(both.error);
  expect(testsFor(graph, both.symbols)).toEqual(["tests/login.ts"]);
  // `./` and absolute spellings resolve to the same file.
  for (const spelling of ["./src/util/format.ts", join(graph.root, "src/util/format.ts")]) {
    const alt = resolveTargets(graph, [spelling]);
    if ("error" in alt) throw new Error(alt.error);
    expect(alt.symbols.map((s) => s.id)).toEqual(both.symbols.map((s) => s.id));
  }
  const store = resolveTargets(graph, ["SessionStore"]);
  if ("error" in store) throw new Error(store.error);
  expect(impact(graph, store.symbols).callers.length).toBeGreaterThan(0);
  const tf = resolveTargets(graph, ["tests/login.ts"]);
  if ("error" in tf) throw new Error(tf.error);
  expect(testsFor(graph, tf.symbols)).toContain("tests/login.ts");
});

test("cli: impact, tests, check --diff, hotspots with --json and exit codes", async () => {
  const { repo, graph } = await committed();
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const code = await main([...args, "--root", repo.root], (t) => out.push(t));
    return { code, out: out.join("\n") };
  };
  const imp = await run("impact", "login", "--json");
  expect(imp.code).toBe(0);
  expect(JSON.parse(imp.out).tests).toEqual(["tests/login.ts"]);
  expect((await run("tests", "formatName")).out).toBe("tests/login.ts");
  expect((await run("check")).code).toBe(0);
  const err = console.error;
  console.error = () => {};
  try {
    expect((await run("impact", "login", "--depth", "0")).code).toBe(2);
    // No target is the working diff, as for the MCP tool: a clean tree has no changed symbols.
    expect((await run("impact")).code).toBe(0);
    expect((await run("impact", "nope")).code).toBe(1);
    expect((await run("check", "--file")).code).toBe(2);
  } finally {
    console.error = err;
  }

  await edit(repo, "src/auth/login.ts", "export function validate", "function validate");
  const bad = await run("check", "--json");
  expect(bad.code).toBe(1);
  expect(JSON.parse(bad.out).counts.error).toBe(1);
  expect((await run("impact", "--diff")).out).toContain("impact ");
  expect((await run("tests", "--diff")).out).toBe("tests/login.ts");
  expect(JSON.parse((await run("hotspots", "--json", "--limit", "3")).out)).toHaveLength(3);
  void graph;
});

test("hotspots: churn x complexity x fan-in, deterministic order", async () => {
  const repo = await copyFixture();
  await repo.commit("initial import");
  for (let i = 1; i <= 4; i++) {
    await edit(repo, "src/auth/login.ts", i === 1 ? "export function validate" : `// t${i - 1}\nexport function validate`, `// t${i}\nexport function validate`);
    await repo.commit(`login ${i}`);
  }
  await edit(repo, "src/util/format.ts", "return value * 2;", "return value * 4;");
  await repo.commit("format");
  const graph = await open(repo);
  const a = hotspots(graph, 50);
  const b = hotspots(graph, 50);
  expect(a).toEqual(b);
  expect(a[0]).toMatchObject({ path: "src/auth/login.ts", churn90d: 5, commits: 5, fanIn: 2 });
  expect(a[0]!.score).toBeCloseTo(1 * a[0]!.complexity * Math.log(3), 2);
  const scores = a.map((h) => h.score);
  expect(scores).toEqual([...scores].sort((x, y) => y - x));
  // zero-score files fall back to churn, complexity, then path
  const zero = a.filter((h) => h.score === 0);
  const sorted = [...zero].sort((x, y) => y.churn90d - x.churn90d || y.complexity - x.complexity || (x.path < y.path ? -1 : 1));
  expect(zero.map((h) => h.path)).toEqual(sorted.map((h) => h.path));
  expect(a.every((h) => !h.path.startsWith("tests/"))).toBe(true);
  expect(hotspots(graph, 2)).toHaveLength(2);
});

test("parseDiff reads new-side hunks, new and deleted files", () => {
  const text = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -3,2 +3,3 @@",
    "+x",
    "@@ -10 +11,0 @@",
    "diff --git a/n.ts b/n.ts",
    "--- /dev/null",
    "+++ b/n.ts",
    "@@ -0,0 +1,4 @@",
    "diff --git a/d.ts b/d.ts",
    "--- a/d.ts",
    "+++ /dev/null",
    "@@ -1,4 +0,0 @@",
  ].join("\n");
  expect(parseDiff(text)).toEqual([
    { path: "a.ts", status: "modified", hunks: [[3, 5], [11, 12]] },
    { path: "n.ts", status: "added", hunks: [[1, 4]] },
    { path: "d.ts", status: "deleted", hunks: [] },
  ]);
});

test("stronglyConnected finds components larger than one node", () => {
  const comps = stronglyConnected(6, [[1], [2], [0, 3], [4], [3], []]);
  expect(comps.map((c) => c.sort())).toEqual(expect.arrayContaining([[0, 1, 2], [3, 4]]));
  expect(comps).toHaveLength(2);
});

test("gitShowMany reads several blobs in one process and maps missing ones to null", async () => {
  const { repo } = await committed();
  const m = await gitShowMany(repo.root, ["HEAD:src/core/a.ts", "HEAD:nope.ts", "HEAD:src/core/b.ts"]);
  expect(m.get("HEAD:src/core/a.ts")).toContain("export function ping");
  expect(m.get("HEAD:nope.ts")).toBeNull();
  expect(m.get("HEAD:src/core/b.ts")).toContain("export function pong");
});
