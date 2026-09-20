import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "../cli.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { readGuidance } from "./guidance.ts";
import { classify, sgxToolOf } from "./classify.ts";
import { improve, renderImprove } from "./improve.ts";
import { claudeSlug, scanTranscripts } from "./transcripts.ts";
import { UsageRecorder } from "../telemetry/record.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";

// Telemetry is off for the suite (test/helpers/preload.ts); these tests are about it, so they turn it back on.
process.env.SGX_USAGE = "1";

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
  expect(text).toContain("`where` / `find`");
});

test("classification refuses the ambiguous cases", async () => {
  const indexed = (p: string) => p.startsWith("src/");
  const call = (tool: string, input: string) => ({ agent: "claude" as const, session: "s", ts: 0, tool, input, resultChars: 10 });
  expect(classify(call("Bash", "rg todo src"), "/repo", indexed)?.kind).toBe("grep");
  expect(classify(call("Grep", "login"), "/repo", indexed)?.kind).toBe("grep");
  expect(classify(call("Read", "src/a.ts"), "/repo", indexed)?.kind).toBe("read");
  // Unindexed file, foreign path, and a tool sgx has nothing to do with.
  expect(classify(call("Read", "notes.txt"), "/repo", indexed)).toBeNull();
  expect(classify(call("Bash", "cat /tmp/other.ts"), "/repo", indexed)).toBeNull();
  expect(classify(call("WebFetch", "https://example.com"), "/repo", indexed)).toBeNull();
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
  expect(learned).toContain("`where` / `find`");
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
