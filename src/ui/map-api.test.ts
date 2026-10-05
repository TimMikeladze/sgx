import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureWithHistory } from "../../test/helpers/repo.ts";
import { startUiServer, type UiServer } from "./server.ts";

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

const api = async <T = any>(ui: UiServer, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const res = await fetch(`${ui.url}/api/${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as T };
};

test("ui.json tells the mod where the server is, and goes away when it stops", async () => {
  const { ui, root } = await serve();
  const file = join(root, ".sgx", "ui.json");
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ url: ui.url, pid: process.pid });
  await ui.stop();
  expect(existsSync(file)).toBe(false);
  cleanups.shift(); // already stopped
});

test("the page edits the map as the human, and the state carries anchors, needs and the timeline", async () => {
  const { ui } = await serve();
  expect((await api(ui, "map/action", { action: "add", label: "Auth", symbols: ["login"] })).status).toBe(200);
  expect((await api(ui, "map/action", { action: "add", label: "Store", parent: "Auth", kind: "decision", options: ["Memory", "Redis"] })).status).toBe(200);
  expect((await api(ui, "map/action", { action: "bogus" })).status).toBe(400);

  const state = (await api(ui, "map")).body;
  expect(state.tree.children[0]).toMatchObject({ label: "Auth", anchors: [{ kind: "symbol" }] });
  expect(state.needs).toEqual(["n2"]);
  expect(state.agent).toEqual({ connected: false });
  expect(state.feed.map((e: { kind: string }) => e.kind)).toEqual(["you", "you"]);

  const detail = (await api(ui, "map/node/n1")).body;
  expect(detail.symbols[0].qualname).toBe("login");
  expect(detail.impact.tests).toContain("tests/login.ts");
});

test("deciding from the page records it, writes the ADR and queues a request any agent can read", async () => {
  const { ui, root } = await serve();
  await api(ui, "map/action", { action: "add", label: "Store", kind: "decision", options: ["Memory", "Redis"], files: ["src/auth/store.ts"] });
  const r = await api(ui, "map/request", { kind: "decide", nodeId: "n1", choice: "Redis" });
  expect(r.status).toBe(200);
  expect(existsSync(join(root, "docs/decisions/store.md"))).toBe(true);
  const state = (await api(ui, "map")).body;
  expect(state.tree.children[0]).toMatchObject({ status: "decided", chosen: "Redis" });
  expect(state.queue).toHaveLength(1);
});

test("side questions need the mod; once it claims, requests are handed over once", async () => {
  const { ui } = await serve();
  expect((await api(ui, "map/request", { kind: "explain", mode: "side" })).status).toBe(409);
  expect((await api(ui, "agent/claim", {})).body.requests).toEqual([]);
  expect((await api(ui, "map")).body.agent.connected).toBe(true);
  await api(ui, "map/request", { kind: "branch", question: "Redis?", req: "r-1" });
  expect((await api(ui, "agent/claim", {})).body.requests).toMatchObject([{ kind: "branch", question: "Redis?", req: "r-1" }]);
  expect((await api(ui, "agent/claim", {})).body.requests).toEqual([]);
});

test("the mod posts session, feed, write-ups and snapshots", async () => {
  const { ui } = await serve();
  await api(ui, "map/action", { action: "add", label: "Auth" });
  await api(ui, "agent/session", { session: { status: "working", plan: [{ id: "t1", text: "Fix", status: "in_progress" }] } });
  await api(ui, "agent/feed", { kind: "prompt", title: "fix login", turnId: "t1" });
  expect((await api(ui, "agent/node", { node: "Auth", doc: "# Auth", focus: true })).status).toBe(200);
  expect((await api(ui, "agent/node", { add: "Cache", parent: "n1", suggested: true })).body.node).toBe("n2");
  expect((await api(ui, "agent/snapshot", { prompt: "fix login" })).body.saved).toBe(true);
  expect((await api(ui, "agent/snapshot", { prompt: "again" })).body.saved).toBe(false);

  const state = (await api(ui, "map")).body;
  expect(state.session.status).toBe("working");
  expect(state.focus.node).toBe("n1");
  expect(state.tree.children[0].doc).toBe("# Auth");
  expect(state.needs).toContain("n2");
  expect((await api(ui, "map/snapshots")).body.snapshots[0]).toMatchObject({ prompt: "fix login", nodes: 2 });
});

test("the map SSE event fires when the map changes in another process", async () => {
  const { ui } = await serve();
  const res = await fetch(`${ui.url}/api/events`);
  const reader = res.body!.getReader();
  const seen = (async () => {
    let text = "";
    while (!text.includes("event: map")) text += new TextDecoder().decode((await reader.read()).value);
    return text;
  })();
  await Bun.sleep(500);
  await api(ui, "map/action", { action: "add", label: "Auth" });
  expect(await Promise.race([seen, Bun.sleep(3000).then(() => "timeout")])).toContain("event: map");
  await reader.cancel();
});

test("an activity line that names a file pings the topic anchoring it; branch diffs stay inside .sgx/worktrees", async () => {
  const { ui } = await serve();
  await api(ui, "map/action", { action: "add", label: "Auth", files: ["src/auth/login.ts"] });
  expect((await api(ui, "agent/feed", { kind: "activity", title: "Reading src/auth/login.ts", file: "src/auth/login.ts" })).body.nodeId).toBe("n1");
  await api(ui, "agent/session", { session: { branches: [{ req: "r-x", worktree: "/etc" }] } });
  expect((await api(ui, "map/branch-diff?req=r-x")).status).toBe(404);
  expect((await api(ui, "map/branch-diff?req=nope")).status).toBe(404);
});
