import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureWithHistory, makeTempRepo } from "../../test/helpers/repo.ts";
import { openGraph } from "../db/graph.ts";
import { UsageRecorder } from "../telemetry/record.ts";
import { addRepo, openRegistry, setActiveWorkspace } from "../workspace/registry.ts";
import { sgxRepo } from "./cli.ts";
import { startUiServer, type UiServer } from "./server.ts";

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

async function serve(): Promise<{ ui: UiServer; root: string }> {
  const repo = await fixtureWithHistory();
  const ui = await startUiServer({ root: repo.root, port: 0 });
  cleanups.push(async () => {
    await ui.stop();
    await repo.cleanup();
  });
  return { ui, root: repo.root };
}

const get = async <T = any>(ui: UiServer, path: string): Promise<{ status: number; body: T }> => {
  const res = await fetch(ui.url + path);
  return { status: res.status, body: (await res.json()) as T };
};

/** One raw HTTP request, so the path reaches the server exactly as written (fetch would normalise `..`). */
async function raw(port: number, target: string): Promise<string> {
  let out = "";
  const done = Promise.withResolvers<void>();
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(_s, d) {
        out += d.toString();
      },
      close: () => done.resolve(),
      error: () => done.resolve(),
    },
  });
  socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  await Promise.race([done.promise, Bun.sleep(3000)]);
  socket.end();
  return out;
}

test("/api/stats responds with the indexed graph", async () => {
  const { ui } = await serve();
  const { status, body } = await get(ui, "/api/stats");
  expect(status).toBe(200);
  expect(body.files).toBeGreaterThan(5);
  expect(body.symbols).toBeGreaterThan(10);
  expect(body.epoch).toBeGreaterThan(0);
  expect(ui.url.startsWith("http://127.0.0.1:")).toBe(true);
});

test("a `../` path request is rejected", async () => {
  const { ui } = await serve();
  for (const p of ["../package.json", "../../../etc/passwd", "%2e%2e/%2e%2e/etc/passwd", "/etc/passwd", "src/../../x"]) {
    const { status, body } = await get(ui, `/api/file?path=${p}`);
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(JSON.stringify(body)).not.toContain("root:");
  }
  for (const target of ["/../../etc/passwd", "/api/../../etc/passwd", "/%2e%2e/etc/passwd", "/api/file?path=../package.json"]) {
    const status = Number((await raw(ui.port, target)).split("\r\n")[0]!.split(" ")[1]);
    expect([400, 403, 404]).toContain(status);
  }
});

test("a malformed percent-encoded path is a 400, not an internal error", async () => {
  const { ui } = await serve();
  const { status, body } = await get(ui, "/api/symbol/%E0%A4%A");
  expect(status).toBe(400);
  expect(body.error).toContain("percent-encoding");
});

test("the symbol, impact and github endpoints refuse missing or invalid arguments", async () => {
  const { ui } = await serve();
  expect((await get(ui, "/api/symbol/")).status).toBe(400);
  expect((await get(ui, "/api/symbol/%20")).status).toBe(400);
  expect((await get(ui, "/api/impact")).body.error).toContain("needs ?target=");
  const gh = await get(ui, "/api/github?state=bogus");
  expect(gh.status).toBe(400);
  expect(gh.body.error).toContain("open, merged, closed or all");
});

test("the API answers for search, symbol, file, modules, hotspots, context, overview and the feed", async () => {
  const { ui } = await serve();
  const found = await get(ui, "/api/search?q=login");
  expect(found.status).toBe(200);
  expect(found.body.hits.length).toBeGreaterThan(0);
  const hit = found.body.hits[0];
  const sym = await get(ui, `/api/symbol/${hit.handle}`);
  expect(sym.status).toBe(200);
  expect(sym.body.ladder.map((l: { level: number }) => l.level)).toEqual([0, 1, 2, 3]);
  expect(sym.body.ladder[3].tokens).toBeGreaterThanOrEqual(sym.body.ladder[1].tokens);
  expect((await get(ui, "/api/symbol/zzzzz")).status).toBe(404);

  const file = await get(ui, `/api/file?path=${encodeURIComponent(hit.path)}`);
  expect(file.status).toBe(200);
  expect(file.body.source.length).toBeGreaterThan(0);
  expect(file.body.symbols.length).toBeGreaterThan(0);
  expect((await get(ui, "/api/file?path=nope.ts")).status).toBe(404);

  const mods = await get(ui, "/api/modules");
  expect(mods.body.modules.length).toBeGreaterThan(1);
  expect(Array.isArray(mods.body.cells)).toBe(true);
  expect((await get(ui, "/api/hotspots")).body.hotspots.length).toBeGreaterThan(0);
  const ctx = await get(ui, "/api/context?task=login%20flow&budget=1500");
  expect(ctx.status).toBe(200);
  expect(ctx.body.tokens).toBeLessThanOrEqual(1500);
  expect(ctx.body.tokens).toBe(Math.ceil(ctx.body.text.length / 4));
  const compact = await get(ui, "/api/context?task=login%20flow&budget=200");
  expect(compact.status).toBe(200);
  expect(compact.body.budget).toBe(200);
  expect(Math.ceil(compact.body.text.length / 4)).toBeLessThanOrEqual(200);
  expect((await get(ui, "/api/context?task=")).status).toBe(400);

  const ov = await get(ui, "/api/overview");
  expect(ov.status).toBe(200);
  expect(ov.body.fidelity.levels).toHaveLength(4);
  expect(ov.body.activity.buckets).toHaveLength(48);
  expect(Array.isArray((await get(ui, "/api/feed")).body.events)).toBe(true);
  expect((await get(ui, "/api/nope")).status).toBe(404);
});

test("the graph API returns a deterministic, bounded symbol neighborhood", async () => {
  const { ui } = await serve();
  const first = await get(ui, "/api/graph?depth=2&limit=20&kinds=calls,references,imports");
  const again = await get(ui, "/api/graph?depth=2&limit=20&kinds=calls,references,imports");
  expect(first.status).toBe(200);
  expect(first.body).toEqual(again.body);
  expect(first.body.nodes.length).toBeGreaterThan(0);
  expect(first.body.nodes.length).toBeLessThanOrEqual(20);
  expect(first.body.nodes.every((node: { handle: string }) => node.handle.startsWith("@"))).toBe(true);
  expect(first.body.links.every((link: { source: string; target: string }) => link.source.startsWith("@") && link.target.startsWith("@"))).toBe(true);

  const seed = first.body.nodes[0].handle;
  const focused = await get(ui, `/api/graph?seed=${encodeURIComponent(seed)}&depth=1&limit=12&kinds=calls,references`);
  expect(focused.status).toBe(200);
  expect(focused.body.seed).toBe(seed);
  expect(focused.body.nodes.some((node: { handle: string }) => node.handle === seed)).toBe(true);
  expect(focused.body.depth).toBe(1);
  expect(focused.body.limit).toBe(12);
  expect((await get(ui, "/api/graph?seed=%40zzzzz")).status).toBe(404);
  expect((await get(ui, "/api/graph?kinds=calls,wat")).status).toBe(400);
});

test("overview exposes package flavors and framework symbol counts", async () => {
  const repo = await makeTempRepo("sgx-ui-flavors-");
  await repo.write("package.json", JSON.stringify({ dependencies: { next: "15.2.1", react: "19.0.0" } }));
  await repo.write("app/page.tsx", "export default function Page() { return <main/> }");
  await repo.write("proxy.ts", "export function proxy() {}");
  await repo.write("schema.graphql", "query GetUser { user { id } }");
  const ui = await startUiServer({ root: repo.root, port: 0 });
  try {
    const ov = await get(ui, "/api/overview");
    expect(ov.body.flavors.packages[0].flavors.map((f: { id: string }) => f.id)).toEqual(["graphql", "nextjs", "react"]);
    expect(ov.body.framework).toEqual({ routes: 0, pages: 1, layouts: 0, middleware: 0, proxies: 1, operations: 1 });
  } finally {
    await ui.stop();
    await repo.cleanup();
  }
});

test("notes can be added and removed through the API", async () => {
  const { ui } = await serve();
  const hit = (await get(ui, "/api/search?q=login")).body.hits[0];
  const res = await fetch(`${ui.url}/api/notes`, { method: "POST", body: JSON.stringify({ handle: hit.handle, text: "<b>why</b> retries" }) });
  expect(res.status).toBe(201);
  const note = (await res.json()) as { id: number; text: string };
  expect(note.text).toBe("<b>why</b> retries");
  expect((await get(ui, `/api/notes?handle=${hit.handle}`)).body.notes).toHaveLength(1);
  expect((await fetch(`${ui.url}/api/notes/${note.id}`, { method: "DELETE" })).status).toBe(200);
});

test("the app shell and its assets are served", async () => {
  const { ui } = await serve();
  for (const path of ["/", "/search?q=context", "/graph", "/flow", "/flow?lens=feature", "/symbol", "/file", "/modules", "/hotspots", "/context", "/symbol/abcde", "/file/src/index.ts"]) {
    const res = await fetch(ui.url + path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
  }
  const html = await (await fetch(ui.url + "/")).text();
  const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css|svg)[^"]*)"/g)].map((m) => m[1]!).filter((u) => !u.startsWith("http"));
  expect(assets.some((a) => a.includes(".js"))).toBe(true);
  expect(assets.some((a) => a.includes(".css"))).toBe(true);
  for (const a of assets) {
    const res = await fetch(new URL(a, ui.url + "/"));
    expect(res.status).toBe(200);
  }
  expect((await fetch(ui.url + "/nowhere")).status).toBe(404);
  // The first request bundles the whole app from source (no HMR cache); on a CI runner that is past 5 s.
}, 60_000);

test("SSE announces the current epoch and each new one after an edit", async () => {
  const { ui, root } = await serve();
  const res = await fetch(`${ui.url}/api/events`);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: { epoch: number; changed: number }[] = [];
  let buf = "";
  const until = async (n: number) => {
    const deadline = Date.now() + 10000;
    while (events.length < n && Date.now() < deadline) {
      const r = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => null)]);
      if (!r || r.done) break;
      buf += decoder.decode(r.value);
      for (const block of buf.split("\n\n").slice(0, -1)) {
        const line = block.split("\n").find((l) => l.startsWith("data: "));
        if (line) events.push(JSON.parse(line.slice(6)));
      }
      buf = buf.slice(buf.lastIndexOf("\n\n") + 2 || 0);
    }
  };
  await until(1);
  expect(events[0]!.epoch).toBe(ui.graph.epoch());
  const file = join(root, "src/auth/login.ts");
  await Bun.write(file, (await Bun.file(file).text()) + "\nexport function uiProbe(): number {\n  return 1;\n}\n");
  await until(2);
  expect(events[1]!.epoch).toBeGreaterThan(events[0]!.epoch);
  expect(events[1]!.changed).toBe(1);
  const feed = await get(ui, "/api/feed");
  const row = feed.body.events.find((e: { path: string }) => e.path === "src/auth/login.ts");
  expect(row.added).toBeGreaterThan(0);
  expect(row.epoch).toBe(events[1]!.epoch);
  expect((await get(ui, "/api/overview")).body.activity.buckets.at(-1).files).toBeGreaterThan(0);
  await reader.cancel();
});

test("history: the initial index is one feed row and no trend until a second epoch", async () => {
  const { ui, root } = await serve();
  const first = await get(ui, "/api/feed");
  const idx = first.body.events.filter((e: { indexed?: unknown }) => e.indexed);
  expect(idx).toHaveLength(1);
  expect(idx[0].path).toBe("");
  expect(idx[0].indexed.files).toBe(ui.graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files").get()!.n);
  const before = (await get(ui, "/api/overview")).body.trend;
  expect(before).toEqual({ points: [], today: null });

  const file = join(root, "src/auth/login.ts");
  await Bun.write(file, (await Bun.file(file).text()) + "\nexport function trendProbe(): number {\n  return 1;\n}\n");
  const deadline = Date.now() + 10000;
  while (ui.graph.epoch() === first.body.epoch && Date.now() < deadline) await Bun.sleep(50);
  const after = (await get(ui, "/api/overview")).body.trend;
  expect(after.points).toHaveLength(2);
  expect(after.today.symbols).toBe(1);
  expect(after.today.files).toBe(0);
  const events = (await get(ui, "/api/feed")).body.events;
  expect(events.at(-1).indexed).toBeTruthy();
  expect(events[0].path).toBe("src/auth/login.ts");
});

test("the demo finds the sgx repository", () => {
  const root = join(import.meta.dir, "..", "..");
  expect(sgxRepo(root)).toBe(root);
});

test("/api/flow serves both lenses and rejects an unknown one", async () => {
  const { ui } = await serve();

  const architecture = await get(ui, "/api/flow?lens=architecture");
  expect(architecture.status).toBe(200);
  expect(architecture.body.lens).toBe("architecture");
  expect(architecture.body.nodes.every((n: any) => n.id.startsWith("mod:"))).toBe(true);

  const expanded = await get(ui, "/api/flow?lens=architecture&expand=src/auth");
  expect(expanded.body.nodes.some((n: any) => n.parent === "mod:src/auth")).toBe(true);

  const feature = await get(ui, "/api/flow?lens=feature&depth=2");
  expect(feature.status).toBe(200);
  expect(feature.body.nodes.some((n: any) => n.flags.includes("entry"))).toBe(true);
  expect(feature.body.nodes.every((n: any) => n.stage <= 2)).toBe(true);

  const bad = await get(ui, "/api/flow?lens=nope");
  expect(bad.status).toBe(400);
  expect(bad.body.error).toMatch(/unknown lens/);
});

test("/api/repos, /api/git and /api/github answer for the served repository", async () => {
  const { ui, root } = await serve();
  // Recorded responses on disk stand in for the provider; no test ever reaches the network.
  await Bun.write(
    join(root, ".sgx", "github.json"),
    JSON.stringify({
      repo: { slug: "acme/widgets", owner: "acme", name: "widgets", url: "https://github.com/acme/widgets", defaultBranch: "main" },
      pulls: [{
        number: 42, title: "Retry login twice on 503", state: "open", author: "dana", base: "main", head: "login-retry",
        updatedTs: 1_767_100_000, additions: 12, deletions: 3, url: "",
        files: [{ path: "src/auth/login.ts", status: "modified", additions: 9, deletions: 2 }],
      }],
      issues: [],
    }),
  );

  const repos = await get(ui, "/api/repos");
  expect(repos.status).toBe(200);
  expect(repos.body.repos).toHaveLength(1);
  expect(repos.body.active).toBe(repos.body.repos[0].slug);
  expect((await get(ui, "/api/stats?repo=nope")).status).toBe(404);

  const git = await get(ui, "/api/git");
  expect(git.status).toBe(200);
  expect(git.body.commits).toBe(5);
  expect(git.body.branch).toBe("main");
  expect(git.body.worktree.clean).toBe(true);
  const commits = await get(ui, "/api/git/commits?limit=3");
  expect(commits.body.commits).toHaveLength(3);
  expect((await get(ui, `/api/git/commit/${commits.body.commits[0].sha}`)).body.changed.length).toBeGreaterThan(0);
  expect((await get(ui, "/api/git/commit/deadbee")).status).toBe(404);
  expect((await get(ui, "/api/git/authors")).body.authors[0].commits).toBe(5);

  // A stale cache refreshes from the provider on read; here that is the recorded fixture.
  const github = await get(ui, "/api/github");
  expect(github.status).toBe(200);
  expect(github.body.repo.provider).toBe("fixture");
  expect(github.body.refresh).toEqual({ skipped: "", error: null });
  expect(github.body.pulls.length).toBeGreaterThan(0);
  const number = github.body.pulls[0].number;
  const pr = await get(ui, `/api/github/pr/${number}`);
  expect(pr.status).toBe(200);
  expect(pr.body.pull.number).toBe(number);
  expect(pr.body.symbols.length).toBeGreaterThan(0);
  expect(pr.body.indexed).toEqual(["src/auth/login.ts"]);
  expect((await get(ui, "/api/github/pr/999999")).status).toBe(404);
  // Syncing is a POST: a GET never triggers one.
  expect((await get(ui, "/api/github/sync")).status).toBe(404);
});

test("the server serves a whole workspace and switches repositories with ?repo=", async () => {
  const home = await mkdtemp(join(tmpdir(), "sgx-ui-home-"));
  const previous = process.env.SGX_HOME;
  process.env.SGX_HOME = home;
  const one = await fixtureWithHistory();
  const two = await fixtureWithHistory();
  const reg = openRegistry(home);
  setActiveWorkspace(reg, "acme");
  addRepo(reg, { root: one.root, project: "platform", slug: "one" });
  addRepo(reg, { root: two.root, project: "platform", slug: "two" });
  reg.close();
  const ui = await startUiServer({ root: one.root, port: 0, scope: { all: true } });
  cleanups.push(async () => {
    await ui.stop();
    await one.cleanup();
    await two.cleanup();
    await rm(home, { recursive: true, force: true });
    if (previous === undefined) delete process.env.SGX_HOME;
    else process.env.SGX_HOME = previous;
  });

  const repos = await get(ui, "/api/repos");
  expect(repos.body.workspace).toBe("acme");
  expect(repos.body.repos.map((r: { slug: string }) => r.slug)).toEqual(["one", "two"]);

  const workspace = await get(ui, "/api/workspace");
  expect(workspace.status).toBe(200);
  expect(workspace.body.repos).toHaveLength(2);
  expect(workspace.body.totals.repos).toBe(2);

  const first = await get(ui, "/api/stats?repo=one");
  const second = await get(ui, "/api/stats?repo=two");
  expect(first.body.root).toBe(one.root);
  expect(second.body.root).toBe(two.root);
});

test("/api/usage serves the recorded calls, its trace and its filters", async () => {
  const { ui, root } = await serve();
  const graph = openGraph(root);
  const recorder = new UsageRecorder("ui-session", "mcp", { name: "claude-code", version: "2.1" });
  recorder.record(graph, { tool: "where", ms: 12, ok: true, out: "x".repeat(400) });
  recorder.record(graph, { tool: "show", ms: 4, ok: false, error: "no symbol matches 'nope'" });
  graph.close();

  const summary = await get(ui, "/api/usage");
  expect(summary.status).toBe(200);
  expect(summary.body.totals.calls).toBe(2);
  expect(summary.body.totals.errors).toBe(1);
  expect(summary.body.tools.map((t: { tool: string }) => t.tool).sort()).toEqual(["show", "where"]);
  expect(summary.body.sessions[0].client).toBe("claude-code");

  const traced = await get(ui, "/api/usage/trace?limit=10&tool=where");
  expect(traced.body.calls).toHaveLength(1);
  expect(traced.body.calls[0].tool).toBe("where");

  const narrow = await get(ui, "/api/usage?since=1s");
  expect(narrow.body.totals.calls).toBeLessThanOrEqual(2);
  expect((await get(ui, "/api/usage?since=whenever")).status).toBe(400);
  expect((await get(ui, "/api/usage?surface=carrier-pigeon")).status).toBe(400);
});
