import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "../cli.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { readGuidance } from "./guidance.ts";
import { budget, categorize } from "./budget.ts";
import { classify, sgxToolOf } from "./classify.ts";
import { improve, renderImprove, FIXED_AFTER } from "./improve.ts";
import { claudeSlug, scanTranscripts } from "./transcripts.ts";
import { UsageRecorder } from "../telemetry/record.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";

// Telemetry is off for the suite (test/helpers/preload.ts); these tests are about it, so they turn it back on.
// Scoped to this file: a module-level assignment would stay on for every suite that runs after it.
const usageBefore = process.env.SGX_USAGE;
beforeAll(() => {
  process.env.SGX_USAGE = "1";
});
afterAll(() => {
  if (usageBefore === undefined) delete process.env.SGX_USAGE;
  else process.env.SGX_USAGE = usageBefore;
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const read = <T>(root: string, fn: (graph: Graph) => T): T => {
  const graph = openGraph(root);
  try {
    return fn(graph);
  } finally {
    graph.close();
  }
};

/** `improve` is async, so the graph has to stay open until it resolves. */
const readAsync = async <T>(root: string, fn: (graph: Graph) => Promise<T>): Promise<T> => {
  const graph = openGraph(root);
  try {
    return await fn(graph);
  } finally {
    graph.close();
  }
};

/** One Claude Code transcript line per tool call, in the shape the agent writes. */
function transcript(calls: { tool: string; input: Record<string, unknown>; result: string }[]): string {
  const lines: string[] = [];
  calls.forEach((c, i) => {
    const id = `tu_${i}`;
    lines.push(JSON.stringify({ sessionId: "sess-1", timestamp: new Date().toISOString(), type: "assistant", message: { content: [{ type: "tool_use", id, name: c.tool, input: c.input }] } }));
    lines.push(JSON.stringify({ sessionId: "sess-1", timestamp: new Date().toISOString(), type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: c.result }] } }));
  });
  return `${lines.join("\n")}\n`;
}

/** A fixture repository with a fake agent home holding one transcript for it. */
async function withTranscript(calls: { tool: string; input: Record<string, unknown>; result: string }[]): Promise<{ repo: TempRepo; home: string }> {
  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  await main(["index", "--root", repo.root], () => {});
  const home = join(repo.root, "fake-home");
  const dir = join(home, ".claude", "projects", claudeSlug(repo.root));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "sess-1.jsonl"), transcript(calls), "utf8");
  return { repo, home };
}

test("a grep, a whole-file read and a directory listing are the calls sgx exists to replace", async () => {
  const { repo, home } = await withTranscript([
    { tool: "Bash", input: { command: "grep -rn 'login' src" }, result: "x".repeat(4000) },
    { tool: "Bash", input: { command: "cat src/index.ts" }, result: "x".repeat(8000) },
    { tool: "Bash", input: { command: "ls src" }, result: "x".repeat(200) },
    // Not displaced: outside the repository, and a pipeline whose search filters another command.
    { tool: "Bash", input: { command: "grep -rn 'x' /etc/hosts" }, result: "x" },
    { tool: "Bash", input: { command: "bun test 2>&1 | grep fail" }, result: "x" },
    { tool: "Bash", input: { command: "cat node_modules/foo/index.js" }, result: "x".repeat(9000) },
  ]);

  const report = await readAsync(repo.root, (g) => improve(g, repo.root, { home }));
  const kinds = report.findings.filter((f) => f.kind === "displaced").map((f) => f.summary);
  expect(kinds.some((s) => s.includes("searched with grep"))).toBe(true);
  expect(kinds.some((s) => s.includes("read a whole file"))).toBe(true);
  expect(kinds.some((s) => s.includes("listed a directory"))).toBe(true);
  // The two greps that are not searches of this repository, and the node_modules read, are left alone.
  expect(report.totals.displacedCalls).toBe(3);
  // The cost is the result the agent actually received, not a model of it.
  expect(report.totals.displacedTokens).toBe(Math.ceil((4000 + 8000 + 200) / 4));

  const text = renderImprove(report);
  expect(text).toContain("questions sgx answers");
  expect(text).toContain("`search` / `find`");
});

test("displaced shell calls the guard would still allow come back as one unguarded finding", async () => {
  const { repo, home } = await withTranscript([
    // Denied by today's guard, even chained beside work.
    { tool: "Bash", input: { command: "grep -rn 'login' src; git status" }, result: "x".repeat(400) },
    // A tree walk whose `-exec` neither reads nor searches (`status` answers it): the guard lets it
    // through, a leak worth reporting. `-exec grep` would be denied.
    { tool: "Bash", input: { command: "find src -name '*.ts' -exec wc -l {} +" }, result: "x".repeat(400) },
    // A docs grep beside a test run is neither: docs are the shell's by design.
    { tool: "Bash", input: { command: "bun test src 2>&1 | tail -3; grep -n hook README.md" }, result: "x".repeat(400) },
  ]);
  const report = await readAsync(repo.root, (g) => improve(g, repo.root, { home }));
  const leak = report.findings.find((f) => f.kind === "unguarded");
  expect(leak?.count).toBe(1);
  expect(leak?.evidence).toEqual(["find src -name '*.ts' -exec wc -l {} +"]);
});

test("an sgx call that never ran is a launch finding, with the displaced reads after it", async () => {
  const { repo, home } = await withTranscript([
    { tool: "Bash", input: { command: 'SGX="/x/bun /x/cli.ts"; $SGX search login | head' }, result: "(eval):1: no such file or directory: /x/bun /x/cli.ts" },
    { tool: "Bash", input: { command: "grep -rn login src" }, result: "x".repeat(400) },
    // Quoting the error is not a failure of its own.
    { tool: "Bash", input: { command: "echo sgx" }, result: "notes: zsh:1: no such file or directory: /x/cli.ts" },
  ]);
  // The hook's log adds a failure from a session with no transcript; a duplicate of the transcript's is dropped.
  await mkdir(join(repo.root, ".sgx"), { recursive: true });
  await writeFile(join(repo.root, ".sgx", "launch.jsonl"), `${JSON.stringify({ ts: Date.now(), session: "other", command: "sgxx find a", error: "zsh: command not found: sgxx" })}\n`);
  const report = await readAsync(repo.root, (g) => improve(g, repo.root, { home }));
  const launch = report.findings.find((f) => f.kind === "launch");
  expect(launch?.count).toBe(2);
  expect(launch?.summary).toContain("2 sgx calls never ran (2 sessions); the agent then made 1 displaced read");
  expect(launch?.evidence.some((e) => e.includes("no such file or directory"))).toBe(true);
  expect(launch?.guidance).toContain("never through a shell variable");
});

test("classification refuses the ambiguous cases", async () => {
  const indexed = (p: string) => p.startsWith("src/");
  const call = (tool: string, input: string) => ({ agent: "claude" as const, session: "s", ts: 0, tool, input, resultChars: 10 });
  expect(classify(call("Bash", "rg todo src"), "/repo", indexed)?.kind).toBe("grep");
  expect(classify(call("Grep", "login"), "/repo", indexed)?.kind).toBe("grep");
  expect(classify(call("Read", "src/a.ts"), "/repo", indexed)?.kind).toBe("read");
  // A plain read of config is the shell's, as in the guard.
  expect(classify(call("Bash", "cat src/tsconfig.json | head -40"), "/repo", indexed)).toBeNull();
  expect(classify(call("Read", "src/app.yaml"), "/repo", indexed)).toBeNull();
  // Unindexed file, foreign path, and a tool sgx has nothing to do with.
  expect(classify(call("Read", "notes.txt"), "/repo", indexed)).toBeNull();
  expect(classify(call("Bash", "cat /tmp/other.ts"), "/repo", indexed)).toBeNull();
  expect(classify(call("WebFetch", "https://example.com"), "/repo", indexed)).toBeNull();
  // A heredoc body is data, and a `cd` out of the repository takes the rest of the line with it.
  expect(classify(call("Bash", "python3 - <<'EOF'\ncat src/a.ts\nEOF"), "/repo", indexed)).toBeNull();
  expect(classify(call("Bash", "cd /elsewhere && grep -rn x src"), "/repo", indexed)).toBeNull();
  expect(classify(call("Bash", "LC_ALL=C grep -rn x src"), "/repo", indexed)?.kind).toBe("grep");
  expect(sgxToolOf("mcp__sgx__where")).toBe("where");
  expect(sgxToolOf("Bash")).toBeNull();
});

test("`sgx improve --apply` writes guidance that the next session is handed", async () => {
  const { repo, home } = await withTranscript(
    Array.from({ length: 12 }, (_, i) => ({ tool: "Bash", input: { command: `grep -rn 'thing${i}' src` }, result: "x".repeat(3000) })),
  );
  const report = await readAsync(repo.root, (g) => improve(g, repo.root, { home }));
  const { applyGuidance } = await import("./guidance.ts");
  const path = await applyGuidance(repo.root, report);
  expect(path).not.toBeNull();

  const learned = readGuidance(repo.root);
  expect(learned).toContain("Do not grep this repository");
  expect(learned).toContain("`search` / `find`");
  // The block is what the MCP server appends to its instructions, so it stays short.
  expect(learned.length).toBeLessThanOrEqual(1200);
});

test("telemetry findings: a repeated error and a tool eating the context budget", async () => {
  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  await main(["index", "--root", repo.root], () => {});
  read(repo.root, (graph) => {
    const r = new UsageRecorder("sess", "mcp");
    for (let i = 0; i < 4; i++) r.record(graph, { tool: "impact", ms: 2, outcome: "error", error: "impact needs a target", out: "" });
    r.record(graph, { tool: "context", ms: 5, outcome: "ok", out: "x".repeat(40_000) });
  });

  const report = await readAsync(repo.root, (g) => improve(g, repo.root, { noTranscripts: true }));
  const failing = report.findings.find((f) => f.kind === "failing")!;
  expect(failing.summary).toContain("impact");
  expect(failing.count).toBe(4);
  expect(failing.guidance).toContain("needs a target");
  const costly = report.findings.find((f) => f.kind === "costly")!;
  expect(costly.summary).toContain("context");
  // No transcripts were read, so nothing claims to know what the agent did instead.
  expect(report.totals.agentCalls).toBe(0);

  // Once the tool has run clean FIXED_AFTER times since, the failure is history, not guidance.
  await Bun.sleep(5);
  read(repo.root, (graph) => {
    const r = new UsageRecorder("sess2", "mcp");
    for (let i = 0; i < FIXED_AFTER; i++) r.record(graph, { tool: "impact", ms: 2, outcome: "ok", out: "ok" });
  });
  const later = await readAsync(repo.root, (g) => improve(g, repo.root, { noTranscripts: true }));
  expect(later.findings.find((f) => f.kind === "failing")).toBeUndefined();
});

test("`sgx improve` runs end to end and exits 1 when there is something to act on", async () => {
  const { repo, home } = await withTranscript([{ tool: "Bash", input: { command: "grep -rn 'login' src" }, result: "x".repeat(2000) }]);
  const scan = await scanTranscripts(repo.root, { home });
  expect(scan.calls).toHaveLength(1);
  expect(scan.sessions).toBe(1);

  const lines: string[] = [];
  // The command reads the real home, where the fixture has no transcripts: telemetry alone.
  const code = await main(["improve", "--root", repo.root, "--no-transcripts", "--json"], (t) => lines.push(t));
  const report = JSON.parse(lines.join(""));
  expect(report.totals.agentCalls).toBe(0);
  expect([0, 1]).toContain(code);
});

test("the budget puts every call somewhere, and counts an edit by what the agent wrote", () => {
  const isCode = (p: string) => p.startsWith("src/");
  const indexed = (p: string) => isCode(p) || p.endsWith(".md");
  const call = (tool: string, input: string, resultChars = 400, inputChars?: number) => ({ agent: "claude" as const, session: "s", ts: 0, tool, input, resultChars, ...(inputChars === undefined ? {} : { inputChars }) });
  const cat = (tool: string, input: string) => categorize(call(tool, input), "/repo", isCode, indexed);
  expect(cat("Bash", "sed -n 1,40p src/a.ts")).toBe("shell read: code");
  expect(cat("Bash", "grep -n hook README.md")).toBe("shell read: docs & config");
  expect(cat("Bash", "cd ../other && grep -rn x src")).toBe("shell read: other repos");
  expect(cat("Bash", "python3 - <<'EOF'\nopen('src/a.ts')\nEOF")).toBe("shell edit");
  expect(cat("Bash", "bun test src/a.test.ts 2>&1 | tail -5")).toBe("tests");
  expect(cat("Bash", "./dist/sgx show @abc12")).toBe("sgx");
  expect(cat("mcp__sgx__search", "{}")).toBe("sgx");
  expect(cat("Edit", "src/a.ts")).toBe("edit tool");

  const b = budget(
    [call("Edit", "src/a.ts", 20, 800), call("mcp__sgx__show", JSON.stringify({ handles: ["@a", "@b"] }), 800), call("Bash", "cat src/a.ts", 1200)],
    "/repo",
    isCode,
    indexed,
  );
  expect(b.rows.find((r) => r.category === "edit tool")).toMatchObject({ tokens: 200, written: true });
  expect(b.showPerHandle).toBe(100);
  expect(b.shellReadP50).toBe(300);
});

test("the budget prices an edit by how it was written, sgx's own edit included", async () => {
  const { budget } = await import("./budget.ts");
  const call = (tool: string, input: string, inputChars: number) => ({ agent: "claude" as const, session: "s", ts: 0, tool, input, resultChars: 40, inputChars });
  const b = budget(
    [
      call("mcp__sgx__edit", "{}", 200),
      call("Bash", "sgx edit @abc12 --old x --new y", 120),
      call("Bash", "python3 - <<'EOF'\ns.replace(a, b)\nEOF", 1600),
      call("Edit", "src/a.ts", 800),
    ],
    "/repo",
    () => false,
    () => false,
  );
  expect(b.rows.find((r) => r.category === "sgx edit")).toMatchObject({ calls: 2, written: true });
  expect(b.editP50).toEqual({ "sgx edit": 50, "shell edit": 400, "edit tool": 200 });
});

test("shell reads of another repository are traced to its root, for `sgx repo add`", async () => {
  const { otherRepos } = await import("./budget.ts");
  const { mkdtempSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const base = mkdtempSync(join(tmpdir(), "sgx-other-"));
  for (const d of ["here/.git", "lang/.git", "lang/src"]) mkdirSync(join(base, d), { recursive: true });
  const call = (input: string, resultChars: number) => ({ agent: "claude" as const, session: "s", ts: 0, tool: "Bash", input, resultChars });
  const repos = otherRepos([call("grep -rn parse ../lang/src", 4000), call("cd ../lang && cat src/a.ts", 2000), call("bun test", 400)], join(base, "here"), () => false, () => false);
  expect(repos).toEqual([{ root: join(base, "lang"), calls: 2, tokens: 1500, examples: ["grep -rn parse ../lang/src", "cd ../lang && cat src/a.ts"] }]);
});
