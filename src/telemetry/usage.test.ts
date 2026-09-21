import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { main } from "../cli.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { createMcpServer } from "../mcp/server.ts";
import { McpSession } from "../mcp/session.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectAgent } from "./agent.ts";
import { federatedUsage } from "../workspace/federate.ts";
import { addRepo, openRegistry } from "../workspace/registry.ts";
import { openScope, resolveScope } from "../workspace/scope.ts";
import { clearUsage, clipArgs, outcomeOfExit, pruneUsage, UsageRecorder, usageEnabled } from "./record.ts";
import { bucketStep, parseWindow, renderGroups, renderSessions, renderTrace, renderUsage, sessions, trace, usageBy, usageSummary } from "./usage.ts";

// The preload turns recording off so other suites never write into this repository's own graph;
// these tests are about recording, and every one of them writes into a fixture.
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

/** A fixture repo with an MCP client wired to its own session, as an agent would connect. */
async function connected(): Promise<{ repo: TempRepo; client: Client; session: McpSession }> {
  const repo = await copyFixture();
  const session = new McpSession(repo.root);
  const server = createMcpServer(session);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "claude-code", version: "9.9" });
  await Promise.all([server.connect(a), client.connect(b)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    await session.close();
    await repo.cleanup();
  });
  return { repo, client, session };
}

const read = <T>(root: string, fn: (graph: Graph) => T): T => {
  const graph = openGraph(root);
  try {
    return fn(graph);
  } finally {
    graph.close();
  }
};

test("every MCP tool call is recorded with its arguments, cost and client", async () => {
  const { repo, client } = await connected();
  await client.callTool({ name: "find", arguments: { query: "login" } });
  await client.callTool({ name: "outline", arguments: { path: "nope/nope.ts" } });

  const rows = read(repo.root, (g) => trace(g, {}, 10));
  expect(rows.map((r) => r.tool).sort()).toEqual(["find", "outline"]);
  const find = rows.find((r) => r.tool === "find")!;
  expect(find.ok).toBe(true);
  expect(find.args).toContain("login");
  expect(find.outTokens).toBeGreaterThan(0);
  expect(find.surface).toBe("mcp");
  // A failed tool call is recorded with the tool's own message, without the epoch footer.
  const failed = rows.find((r) => r.tool === "outline")!;
  expect(failed.ok).toBe(false);
  expect(failed.error).toBe("nothing indexed at 'nope/nope.ts'");

  const [s] = read(repo.root, (g) => sessions(g));
  expect(s?.client).toBe("claude-code");
  expect(s?.surface).toBe("mcp");
  expect(s?.calls).toBe(2);
  expect(s?.errors).toBe(1);
});

test("a repeated show is credited to the ledger, and the summary adds it up", async () => {
  const { repo, client } = await connected();
  const found = (await client.callTool({ name: "find", arguments: { query: "login" } })) as { content: { text: string }[] };
  const handle = /@\w+/.exec(found.content[0]!.text)![0];
  await client.callTool({ name: "show", arguments: { handles: [handle] } });
  await client.callTool({ name: "show", arguments: { handles: [handle] } });

  const summary = read(repo.root, (g) => usageSummary(g));
  expect(summary.totals.calls).toBe(3);
  expect(summary.totals.sessions).toBe(1);
  expect(summary.totals.outTokens).toBeGreaterThan(0);
  // The second show comes back as a one-line reference; the bytes it did not send are the saving.
  expect(summary.totals.savedBytes).toBeGreaterThan(0);
  const show = summary.tools.find((t) => t.tool === "show")!;
  expect(show.calls).toBe(2);
  expect(show.savedBytes).toBeGreaterThan(0);
  expect(summary.transitions).toContainEqual({ from: "find", to: "show", count: 1 });
  expect(summary.transitions).toContainEqual({ from: "show", to: "show", count: 1 });
  expect(summary.args.find((a) => a.tool === "show")?.count).toBe(2);
  expect(renderUsage(summary)).toContain("show");
  expect(renderTrace(summary.recent)).toContain("show");
});

test("CLI runs are recorded once the graph exists, and `sgx usage --json` reads them back", async () => {
  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  const lines: string[] = [];
  const out = (t: string) => lines.push(t);
  expect(await main(["index", "--root", repo.root], out)).toBe(0);
  expect(await main(["find", "login", "--root", repo.root], out)).toBe(0);

  const rows = read(repo.root, (g) => trace(g, {}, 10));
  expect(rows.map((r) => r.tool)).toEqual(["find", "index"]);
  expect(rows.every((r) => r.surface === "cli")).toBe(true);
  expect(rows.find((r) => r.tool === "find")!.args).toBe("login");
  // The measured output is what the command printed, so a CLI run carries a token cost too.
  expect(rows.find((r) => r.tool === "find")!.outTokens).toBeGreaterThan(0);

  lines.length = 0;
  expect(await main(["usage", "--root", repo.root, "--json"], out)).toBe(0);
  const summary = JSON.parse(lines.join(""));
  expect(summary.totals.calls).toBe(2);
  expect(summary.tools.map((t: { tool: string }) => t.tool).sort()).toEqual(["find", "index"]);

  // `usage` itself is never counted: reading the rows is not usage of the graph.
  expect(read(repo.root, (g) => trace(g, {}, 10)).some((r) => r.tool === "usage")).toBe(false);
});

test("filters narrow the window, and --clear forgets everything", async () => {
  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  const out = () => {};
  await main(["index", "--root", repo.root], out);
  await main(["find", "login", "--root", repo.root], out);

  expect(read(repo.root, (g) => usageSummary(g, { tool: "find" }).totals.calls)).toBe(1);
  expect(read(repo.root, (g) => usageSummary(g, { surface: "mcp" }).totals.calls)).toBe(0);
  expect(read(repo.root, (g) => usageSummary(g, { since: Date.now() + 60_000 }).totals.calls)).toBe(0);

  const lines: string[] = [];
  expect(await main(["usage", "--root", repo.root, "--clear"], (t) => lines.push(t))).toBe(0);
  expect(lines.join("")).toContain("cleared 2");
  expect(read(repo.root, (g) => usageSummary(g).totals.calls)).toBe(0);
  expect(read(repo.root, (g) => renderUsage(usageSummary(g)))).toContain("no tool calls recorded yet");
  expect(renderSessions([])).toBe("no sessions recorded");
});

test("SGX_USAGE=0 records nothing", async () => {
  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  const previous = process.env.SGX_USAGE;
  process.env.SGX_USAGE = "0";
  try {
    expect(usageEnabled()).toBe(false);
    await main(["index", "--root", repo.root], () => {});
    await main(["find", "login", "--root", repo.root], () => {});
    expect(read(repo.root, (g) => usageSummary(g).totals.calls)).toBe(0);
  } finally {
    if (previous === undefined) delete process.env.SGX_USAGE;
    else process.env.SGX_USAGE = previous;
  }
});

test("retention drops the oldest calls and the sessions left empty", async () => {
  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  read(repo.root, (graph) => {
    const a = new UsageRecorder("session-a", "mcp");
    const b = new UsageRecorder("session-b", "cli");
    for (let i = 0; i < 5; i++) a.record(graph, { tool: "find", ms: 1, ok: true, out: "x" });
    for (let i = 0; i < 5; i++) b.record(graph, { tool: "show", ms: 1, ok: true, out: "x" });
    expect(pruneUsage(graph, 4)).toBe(6);
    expect(usageSummary(graph).totals.calls).toBe(4);
    expect(sessions(graph).map((s) => s.id)).toEqual(["session-b"]);
    expect(clearUsage(graph)).toBe(4);
  });
});

test("windows, buckets and argument clipping behave at the edges", () => {
  expect(parseWindow("30m")).toBe(1_800_000);
  expect(parseWindow("2w")).toBe(1_209_600_000);
  expect(parseWindow("12")).toBe(43_200_000); // bare numbers are hours
  expect(parseWindow("soon")).toBeNull();
  expect(parseWindow("0d")).toBeNull();
  expect(bucketStep(60_000)).toBe(60_000);
  expect(bucketStep(7 * 24 * 3_600_000)).toBe(6 * 3_600_000);
  expect(clipArgs({})).toBe("");
  expect(clipArgs({ q: "x".repeat(500) }).length).toBe(240);
  expect(clipArgs(undefined)).toBe("");
});

test("a finding is not a failure: exit 1 is recorded with its reason, exit 2 is an error", async () => {
  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  const out = () => {};
  await main(["index", "--root", repo.root], out);
  // `where` without a semantic layer and with no name to fall back on answers in the negative; a bad flag is misuse.
  expect(await main(["where", "zzqx wwvk", "--root", repo.root], out)).toBe(1);
  expect(await main(["impact", "login", "--depth", "0", "--root", repo.root], out)).toBe(2);

  const summary = read(repo.root, (g) => usageSummary(g));
  const where = summary.tools.find((t) => t.tool === "where")!;
  const impact = summary.tools.find((t) => t.tool === "impact")!;
  expect(where.findings).toBe(1);
  expect(where.errors).toBe(0);
  expect(impact.errors).toBe(1);
  expect(impact.findings).toBe(0);
  expect(summary.totals.errors).toBe(1);
  expect(summary.totals.findings).toBe(1);

  // The reason is kept, so the board never prints a bare `1× impact:`.
  expect(summary.errors.map((e) => e.error).join(" ")).toContain("--depth needs an integer");
  const rows = read(repo.root, (g) => trace(g, {}, 10));
  expect(rows.find((r) => r.tool === "where")!.outcome).toBe("finding");
  expect(rows.find((r) => r.tool === "where")!.error).not.toBe("");
  expect(renderTrace(rows)).toContain("~where");

  // Only errors move the error rate; findings are counted beside it.
  const text = renderUsage(summary);
  expect(text).toContain("finding");
  expect(text).toContain("share");
});

test("exit codes map to outcomes, and the token share names the expensive tool", async () => {
  expect(outcomeOfExit(0)).toBe("ok");
  expect(outcomeOfExit(1)).toBe("finding");
  expect(outcomeOfExit(2)).toBe("error");

  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  read(repo.root, (graph) => {
    const r = new UsageRecorder("session-share", "mcp");
    r.record(graph, { tool: "context", ms: 1, outcome: "ok", out: "x".repeat(3000) });
    r.record(graph, { tool: "find", ms: 1, outcome: "ok", out: "x".repeat(1000) });
    const tools = usageSummary(graph).tools;
    expect(Math.round(100 * tools.find((t) => t.tool === "context")!.tokenShare)).toBe(75);
    expect(Math.round(100 * tools.find((t) => t.tool === "find")!.tokenShare)).toBe(25);
  });
});

test("calls made before the graph is open are written once it is", async () => {
  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  await main(["index", "--root", repo.root], () => {});
  const r = new UsageRecorder("cold-session", "mcp");
  // The first calls of a cold session arrive while the repository is still indexing.
  r.record(undefined, { tool: "where", ms: 5, outcome: "ok", out: "held" });
  r.record(undefined, { tool: "show", ms: 6, outcome: "ok", out: "held too" });
  expect(read(repo.root, (g) => usageSummary(g, { session: "cold-session" }).totals.calls)).toBe(0);

  read(repo.root, (graph) => {
    r.record(graph, { tool: "impact", ms: 7, outcome: "ok", out: "now open" });
    const rows = trace(graph, { session: "cold-session" }, 10);
    expect(rows.map((x) => x.tool).sort()).toEqual(["impact", "show", "where"]);
    // The held calls keep their own order and arrive before the one that opened the graph.
    expect(rows.map((x) => x.tool).reverse()).toEqual(["where", "show", "impact"]);
  });
});

test("detectAgent names the agent from its own environment, and SGX_CLIENT wins", () => {
  expect(detectAgent({})).toEqual({ name: "shell", version: "" });
  expect(detectAgent({ CLAUDECODE: "1", CLAUDE_CODE_VERSION: "2.1" })).toEqual({ name: "claude-code", version: "2.1" });
  expect(detectAgent({ CODEX_HOME: "/x" }).name).toBe("codex");
  expect(detectAgent({ FX_SESSION: "abc" }).name).toBe("fx");
  expect(detectAgent({ OPENCODE: "1", OPENCODE_PID: "42" }).name).toBe("opencode");
  // A wrapper's config dir is not opencode itself naming the agent.
  expect(detectAgent({ OPENCODE_CONFIG_DIR: "/x" }).name).toBe("shell");
  // An agent sgx has never heard of can name itself, and the name is always a slug.
  expect(detectAgent({ CLAUDECODE: "1", SGX_CLIENT: "My Agent" })).toEqual({ name: "my-agent", version: "" });
  expect(detectAgent({ CODEX_HOME: "" }).name).toBe("shell");
});

test("CLI runs record the agent, and --by agent groups calls by it", async () => {
  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  const out: string[] = [];
  const run = async (env: Record<string, string>, ...args: string[]) => {
    const saved = { ...process.env };
    Object.assign(process.env, { SGX_SESSION: "test-session", ...env });
    try {
      await main(["--root", repo.root, ...args], (t) => out.push(t));
    } finally {
      for (const k of [...Object.keys(env), "SGX_SESSION"]) delete process.env[k];
      Object.assign(process.env, saved);
    }
  };
  await run({ SGX_CLIENT: "claude-code" }, "index");
  await run({ SGX_CLIENT: "claude-code" }, "find", "login");
  await run({ SGX_CLIENT: "codex" }, "find", "login");

  const rows = read(repo.root, (g) => usageBy(g, {}, "agent"));
  expect(rows.map((r) => [r.key, r.calls])).toEqual([["claude-code", 2], ["codex", 1]]);
  expect(rows[0]!.tools).toContain("find");
  // The same rows filter down to one agent, on every view.
  expect(read(repo.root, (g) => trace(g, { client: "codex" }, 10)).map((r) => r.tool)).toEqual(["find"]);
  expect(renderGroups("agent", rows)).toContain("claude-code");
});

test("--by repo and --by project merge every repository in the scope", async () => {
  const a = await copyFixture();
  const b = await copyFixture();
  cleanups.push(() => a.cleanup());
  cleanups.push(() => b.cleanup());
  const home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const reg = openRegistry(home);
  cleanups.push(() => reg.close());

  for (const r of [a, b]) {
    const graph = openGraph(r.root);
    try {
      const rec = new UsageRecorder("s", "cli", { name: "claude-code", version: "" });
      rec.record(graph, { tool: "find", ms: 5, out: "x" });
    } finally {
      graph.close();
    }
  }
  addRepo(reg, { root: a.root, project: "alpha" });
  addRepo(reg, { root: b.root, project: "beta" });

  const scope = openScope(resolveScope(a.root, { all: true }, reg));
  try {
    expect(federatedUsage(scope, {}, "repo").map((r) => r.calls)).toEqual([1, 1]);
    const projects = federatedUsage(scope, {}, "project");
    expect(projects.map((r) => r.key).sort()).toEqual(["alpha", "beta"]);
    // A dimension that is not the repository sums the same key across all of them.
    expect(federatedUsage(scope, {}, "agent")).toMatchObject([{ key: "claude-code", calls: 2 }]);
  } finally {
    scope.close();
  }
});
