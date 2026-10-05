import { afterEach, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { openRegistry, MEMORY_REGISTRY } from "../workspace/registry.ts";
import { copyFixture } from "../../test/helpers/repo.ts";
import { federatedResolver } from "./anchors.ts";
import { exportMap, importMap, parseMap, serializeMap } from "./export.ts";
import { MapStore } from "./map.ts";
import { toAscii, toOutline } from "./render.ts";
import { openRepoMap } from "./scope.ts";
import { refreshAnchors, staleAnchors } from "./stale.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(): Promise<{ root: string; graph: Graph; map: MapStore }> {
  const repo = await copyFixture();
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await indexRepo(graph);
  return { root: repo.root, graph, map: openRepoMap(graph) };
}

test("add, find by id/label/path, upsert on re-add, and events", async () => {
  const { map } = await fixture();
  expect(map.add("Auth", "root", { note: "login and sessions", files: ["src/auth/login.ts"] }).ok).toBe(true);
  const child = map.add("Login flow", "Auth", { symbols: ["login"] });
  expect(child.ok && child.node?.anchors[0]?.kind).toBe("symbol");
  expect(map.find("Auth / Login flow")?.id).toBe(child.ok ? child.node!.id : "");
  expect(map.find("login flow")?.label).toBe("Login flow");

  const again = map.add("auth", "root", { note: "updated" });
  expect(again.ok && again.message).toBe('updated "Auth"');
  expect(map.count()).toBe(2);
  expect(map.events().map((e) => e.type)).toEqual(["add", "add", "update"]);
});

test("refuses unknown parents, long labels, bad statuses and unresolvable anchors without writing", async () => {
  const { map } = await fixture();
  expect(map.add("X", "Nope").message).toBe('no node matches "Nope"');
  expect(map.add("one two three four five six").ok).toBe(false);
  expect(map.add("Risky", "root", { kind: "risk", status: "decided" }).message).toContain("does not fit a risk");
  expect(map.add("Ghost", "root", { symbols: ["noSuchSymbol"] }).message).toBe('no symbol matches "noSuchSymbol"');
  expect(map.add("Ghost", "root", { files: ["src/missing.ts"] }).ok).toBe(false);
  expect(map.count()).toBe(0);
});

test("decisions: default open, decide picks an option, unknown option refused", async () => {
  const { map } = await fixture();
  const r = map.add("Session store", "root", { kind: "decision", options: ["Memory", { label: "Redis", note: "shared" }] });
  expect(r.ok && r.node?.status).toBe("open");
  expect(map.needsYou().map((n) => n.label)).toEqual(["Session store"]);
  expect(map.decide("Session store", "Postgres").ok).toBe(false);
  const d = map.decide("Session store", "redis");
  expect(d.ok && d.node?.chosen).toBe("Redis");
  expect(d.ok && d.node?.status).toBe("decided");
  expect(map.needsYou()).toEqual([]);
  expect(map.events().at(-1)?.type).toBe("decide");
});

test("move refuses cycles; remove takes descendants and their anchors", async () => {
  const { map, graph } = await fixture();
  map.add("A");
  map.add("B", "A", { symbols: ["validate"] });
  expect(map.move("A", "B").message).toBe("cannot move a node under itself");
  expect(map.move("B", "root").ok).toBe(true);
  map.move("B", "A");
  expect(map.remove("A").message).toBe('removed "A" and 1 descendants');
  expect(graph.db.query("SELECT COUNT(*) AS n FROM map_anchors").get()).toEqual({ n: 0 });
});

test("staleness: an edited anchored body is changed, a deleted file is dangling, refresh clears it", async () => {
  const { root, graph, map } = await fixture();
  map.add("Login", "root", { symbols: ["login"] });
  map.add("Format", "root", { files: ["src/util/format.ts"] });
  expect(staleAnchors(map)).toEqual([]);

  const path = join(root, "src/auth/login.ts");
  await writeFile(path, (await readFile(path, "utf8")).replace('throw new Error("invalid user")', 'throw new Error("bad user")'));
  await rm(join(root, "src/util/format.ts"));
  await indexRepo(graph);

  const stale = staleAnchors(map);
  expect(stale.map((s) => `${s.label}:${s.state}`).sort()).toEqual(["Format:dangling", "Login:changed"]);
  expect(toAscii(map.tree(), { stale })).toContain("Login ~changed");
  expect(refreshAnchors(map, map.find("Login")!)).toBe(1);
  expect(staleAnchors(map).map((s) => s.label)).toEqual(["Format"]);
});

test("nodesForFile matches file anchors and symbol anchors in that file", async () => {
  const { graph, map } = await fixture();
  map.add("Auth", "root", { files: ["src/auth/login.ts"] });
  map.add("Validation", "root", { symbols: ["validate"] });
  const handles = graph.db.query<{ handle: string }, []>("SELECT s.handle FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = 'src/auth/login.ts'").all().map((r) => r.handle);
  expect(map.nodesForFile("/abs/repo/src/auth/login.ts", handles).map((n) => n.label).sort()).toEqual(["Auth", "Validation"]);
  expect(map.nodesForFile("src/core/a.ts")).toEqual([]);
});

test("inbox delivers pending items once and ack closes them", async () => {
  const { map } = await fixture();
  const item = map.post("answer", "Use Redis", "n1");
  expect(map.inbox(true).map((i) => i.text)).toEqual(["Use Redis"]);
  expect(map.inbox()).toEqual([]);
  expect(map.ack(item.id)).toBe(true);
});

test("outline is budgeted and reports what it left out", async () => {
  const { map } = await fixture();
  for (const l of ["Alpha", "Beta", "Gamma", "Delta"]) map.add(l, "root", { note: "x".repeat(40) });
  const out = toOutline(map.tree(), 120);
  expect(out).toContain("- Alpha [n1]");
  expect(out).toContain("more nodes (sgx map for all)");
});

test("export/import round trip, and legacy codemap files become anchors", async () => {
  const { map } = await fixture();
  map.add("Auth", "root", { files: ["src/auth/login.ts"], note: "n" });
  map.add("Pick", "Auth", { kind: "decision", options: ["A", "B"], chosen: "A" });
  const json = serializeMap(exportMap(map));
  map.clear();
  const report = importMap(map, parseMap(json));
  expect(report).toEqual({ nodes: 2, skipped: [] });
  expect(serializeMap(exportMap(map))).toBe(json);

  const legacy = JSON.stringify({
    root: { id: "root", label: "Old", children: [{ id: "n1", label: "Auth", files: ["src/auth/login.ts", "gone.ts"], children: [{ id: "n2", label: "Idea", kind: "idea", suggested: true, children: [] }] }] },
    nextId: 3,
  });
  const r = importMap(map, parseMap(legacy));
  expect(r.nodes).toBe(2);
  expect(r.skipped).toEqual(["Auth: gone.ts"]);
  expect(map.find("Idea")?.flags).toEqual(["suggested"]);
});

test("scoped maps live in the registry and anchor across repositories", async () => {
  const a = await fixture();
  const b = await fixture();
  const reg = openRegistry(MEMORY_REGISTRY);
  cleanups.push(() => reg.close());
  const resolver = federatedResolver(["api", "web"], (s) => (s === "api" ? a.graph : s === "web" ? b.graph : null));
  const ws = new MapStore(reg.db, "workspace:default", resolver, "default");
  const r = ws.add("Shared auth", "root", { symbols: ["api:login"], files: ["web:src/auth/store.ts"] });
  expect(r.ok && r.node?.anchors.map((x) => x.target.split(":")[0])).toEqual(["web", "api"]);
  expect(ws.add("Bare", "root", { symbols: ["login"] }).message).toContain("ambiguous");
  // Repository maps are untouched.
  expect(a.map.count()).toBe(0);
});
