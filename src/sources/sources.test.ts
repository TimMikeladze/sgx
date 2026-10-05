import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import { main } from "../cli.ts";
import { packContext } from "../context/pack.ts";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fetchSource, SourceError } from "./fetch.ts";
import { getSource, isSourcePath, listSources, parseTtl, readManifest, remoteNotice, renderManifest, sourceOfPath } from "./store.ts";
import { addSource, syncAll, syncSource } from "./sync.ts";
import { nameFor } from "./cli.ts";
import { startWatcher } from "../watch/watcher.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A repo with one covered file, plus a vendor directory outside it to mirror. */
async function repoWithVendor(): Promise<{ repo: TempRepo; vendor: string }> {
  const repo = await makeTempRepo("sgx-src-");
  cleanups.push(() => repo.cleanup());
  await repo.write("src/billing/charge.ts", "export function chargeCustomer(id: string, cents: number) {\n  return { id, cents };\n}\n");
  await repo.commit("initial", "2026-01-01T10:00:00Z");
  const vendor = await mkdtemp(join(tmpdir(), "sgx-vendor-"));
  cleanups.push(() => rm(vendor, { recursive: true, force: true }));
  await writeFile(join(vendor, "webhooks.md"), "# Webhooks\n\n## charge.succeeded\n\nFires when a charge completes.\n");
  return { repo, vendor };
}

function graphOf(root: string) {
  const g = openGraph(root);
  cleanups.push(() => g.close());
  return g;
}

test("a file source is mirrored, indexed, covered and written to the manifest", async () => {
  const { repo, vendor } = await repoWithVendor();
  const graph = graphOf(repo.root);
  await indexRepo(graph);

  const added = await addSource(graph, { name: "vendor", uri: vendor, covers: ["src/billing/**"], ttl: 604800 });
  expect(added).toMatchObject({ name: "vendor", status: "fetched", files: 1 });

  // Mirrored under .sgx/, which the walker skips, and indexed as ordinary symbols.
  const mirrored = join(repo.root, ".sgx/sources/vendor/webhooks.md");
  expect(existsSync(mirrored)).toBe(true);
  const heading = graph
    .stmt<{ path: string; name: string }, []>("SELECT f.path, s.name FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.name LIKE '%charge.succeeded%'")
    .get();
  expect(heading?.path).toBe(".sgx/sources/vendor/webhooks.md");

  // The file carries its source, which is what keeps reconciliation off it.
  const row = graph.stmt<{ source_id: number | null }, [string]>("SELECT source_id FROM files WHERE path = ?").get(".sgx/sources/vendor/webhooks.md");
  expect(row?.source_id).toBe(getSource(graph, "vendor")!.id);

  // `covers:` from the manifest became a documents edge, so `sgx docs` sees it.
  const edges = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM edges WHERE kind = 'documents'").get()!.n;
  expect(edges).toBe(1);

  const manifest = await readFile(join(repo.root, ".sgx/sources.toml"), "utf8");
  expect(manifest).toContain('name = "vendor"');
  expect(manifest).toContain('covers = ["src/billing/**"]');
  expect(await readFile(join(repo.root, ".sgx/.gitignore"), "utf8")).toContain("!sources.toml");
});

test("an ordinary index never removes mirrored source files", async () => {
  const { repo, vendor } = await repoWithVendor();
  const graph = graphOf(repo.root);
  await indexRepo(graph);
  await addSource(graph, { name: "vendor", uri: vendor, covers: [], ttl: undefined });

  const count = () => graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files WHERE source_id IS NOT NULL").get()!.n;
  expect(count()).toBe(1);
  // A full pass, including a forced one: the walker never sees `.sgx/`, so it must not conclude the
  // file is gone. This is the whole invariant.
  await indexRepo(graph);
  expect(count()).toBe(1);
  await indexRepo(graph, { force: true });
  expect(count()).toBe(1);
  expect(existsSync(join(repo.root, ".sgx/sources/vendor/webhooks.md"))).toBe(true);
});

test("sync detects unchanged content, picks up edits, and drops files that vanished upstream", async () => {
  const { repo, vendor } = await repoWithVendor();
  const graph = graphOf(repo.root);
  await indexRepo(graph);
  await addSource(graph, { name: "vendor", uri: vendor, covers: [], ttl: undefined });
  const first = getSource(graph, "vendor")!;

  expect((await syncSource(graph, getSource(graph, "vendor")!)).status).toBe("unchanged");
  expect(getSource(graph, "vendor")!.changedTs).toBe(first.changedTs);

  await writeFile(join(vendor, "webhooks.md"), "# Webhooks\n\n## charge.refunded\n\nNew section.\n");
  await writeFile(join(vendor, "errors.md"), "# Errors\n");
  const second = await syncSource(graph, getSource(graph, "vendor")!);
  expect(second).toMatchObject({ status: "fetched", files: 2 });
  expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM symbols WHERE name LIKE '%charge.refunded%'").get()!.n).toBe(1);

  await rm(join(vendor, "errors.md"));
  const third = await syncSource(graph, getSource(graph, "vendor")!);
  expect(third.files).toBe(1);
  expect(graph.stmt<{ n: number }, [string]>("SELECT count(*) AS n FROM files WHERE path = ?").get(".sgx/sources/vendor/errors.md")!.n).toBe(0);
});

test("sync --stale respects the ttl, and the manifest is the source of truth", async () => {
  const { repo, vendor } = await repoWithVendor();
  const graph = graphOf(repo.root);
  await indexRepo(graph);
  await addSource(graph, { name: "vendor", uri: vendor, covers: [], ttl: 3600 });

  // Fetched a moment ago: not due.
  expect(await syncAll(graph, { stale: true })).toEqual([]);
  graph.stmt("UPDATE sources SET fetched_ts = ?").run(Date.now() - 7200 * 1000);
  expect((await syncAll(graph, { stale: true })).map((r) => r.name)).toEqual(["vendor"]);

  // A manifest that no longer lists the source removes it, so a pull is enough.
  await writeFile(join(repo.root, ".sgx/sources.toml"), "# empty\n");
  await syncAll(graph);
  expect(listSources(graph)).toEqual([]);
  expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files WHERE source_id IS NOT NULL").get()!.n).toBe(0);
});

test("`sgx source` add, list, show and rm round-trip through the CLI", async () => {
  const { repo, vendor } = await repoWithVendor();
  await main(["init", "--root", repo.root], () => {});

  const out: string[] = [];
  expect(await main(["source", "add", vendor, "--as", "vendor", "--covers", "src/billing/**", "--ttl", "7d", "--root", repo.root], (t) => out.push(t))).toBe(0);
  expect(out[0]).toContain("vendor: fetched");

  const listed: string[] = [];
  await main(["source", "list", "--root", repo.root], (t) => listed.push(t));
  expect(listed[0]).toContain("vendor");
  expect(listed[0]).toContain("covers src/billing/**");

  const shown: string[] = [];
  await main(["source", "show", "vendor", "--root", repo.root], (t) => shown.push(t));
  expect(shown[0]).toContain(".sgx/sources/vendor/webhooks.md");
  expect(shown[0]).toContain("covers src/billing/charge.ts");

  const removed: string[] = [];
  expect(await main(["source", "rm", "vendor", "--root", repo.root], (t) => removed.push(t))).toBe(0);
  expect(existsSync(join(repo.root, ".sgx/sources/vendor"))).toBe(false);
  expect(await readFile(join(repo.root, ".sgx/sources.toml"), "utf8")).not.toContain("vendor");
  // Its search rows go with it: a leftover one made the next new symbol that reused its id fail to index.
  const graph = openGraph(repo.root);
  try {
    expect(graph.db.query("SELECT COUNT(*) AS n FROM symbols_fts WHERE rowid NOT IN (SELECT id FROM symbols)").get()).toEqual({ n: 0 });
  } finally {
    graph.close();
  }
});

test("context leaves remote text out unless asked, and then caps its share", async () => {
  const { repo, vendor } = await repoWithVendor();
  const graph = graphOf(repo.root);
  await indexRepo(graph);
  await writeFile(join(vendor, "webhooks.md"), "# Webhooks\n\n## charge.succeeded\n\nFires when chargeCustomer completes.\n");
  await addSource(graph, { name: "vendor", uri: vendor, covers: [], ttl: undefined });

  const plain = packContext(graph, "charge succeeded webhook", { budget: 400 });
  expect(plain.symbols.every((s) => !isSourcePath(s.path))).toBe(true);

  const withRemote = packContext(graph, "charge succeeded webhook", { budget: 400, remote: true });
  expect(withRemote.symbols.some((s) => isSourcePath(s.path))).toBe(true);

  // A page far bigger than the remote share is left out entirely rather than eating the budget:
  // the code the task is about still gets in.
  await writeFile(
    join(vendor, "webhooks.md"),
    `# Webhooks\n\n${Array.from({ length: 60 }, (_, i) => `## charge.event${i}\n\nCharge customer webhook paragraph ${i}, describing when it fires.\n`).join("\n")}`,
  );
  await syncSource(graph, getSource(graph, "vendor")!);
  const big = packContext(graph, "charge succeeded webhook", { budget: 400, remote: true });
  const remoteChars = big.text
    .split("\n\n")
    .filter((block) => block.includes(".sgx/sources/"))
    .join("").length;
  expect(remoteChars).toBeLessThanOrEqual(0.25 * 400 * 4);
  expect(big.symbols.some((s) => s.path === "src/billing/charge.ts")).toBe(true);
});

test("http sources: markdown is mirrored, 304 is unchanged, HTML and off-host redirects are refused", async () => {
  const { repo } = await repoWithVendor();
  const graph = graphOf(repo.root);
  await indexRepo(graph);

  let ifNoneMatch: string | null = null;
  const seen = (): string | null => ifNoneMatch;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const headers = new Headers(init.headers);
    if (u.pathname === "/docs.md") {
      ifNoneMatch = headers.get("if-none-match");
      if (ifNoneMatch === '"v1"') return new Response(null, { status: 304 });
      return new Response("# Remote\n\n## remoteThing\n\nBody.\n", { headers: { "content-type": "text/markdown", etag: '"v1"' } });
    }
    if (u.pathname === "/page.html") return new Response("<h1>hi</h1>", { headers: { "content-type": "text/html" } });
    if (u.pathname === "/away") return new Response(null, { status: 302, headers: { location: "https://elsewhere.test/x.md" } });
    if (u.pathname === "/big") return new Response("x", { headers: { "content-type": "text/plain", "content-length": String(50 * 1024 * 1024) } });
    return new Response("nope", { status: 404 });
  }) as unknown as typeof fetch;

  const added = await addSource(graph, { name: "remote", uri: "https://docs.test/docs.md", covers: [], ttl: undefined }, { fetchImpl });
  expect(added.status).toBe("fetched");
  expect(await readFile(join(repo.root, ".sgx/sources/remote/docs.md"), "utf8")).toContain("remoteThing");
  expect(getSource(graph, "remote")!.etag).toBe('"v1"');
  // No identifying headers go out: the request carries a bare user agent and nothing else about us.
  expect(seen()).toBe(null);

  const again = await syncSource(graph, getSource(graph, "remote")!, { fetchImpl });
  expect(again.status).toBe("unchanged");
  expect(seen()).toBe('"v1"');

  await expect(fetchSource(repo.root, "https://docs.test/page.html", { fetchImpl })).rejects.toThrow("tier 2");
  await expect(fetchSource(repo.root, "https://docs.test/away", { fetchImpl })).rejects.toThrow("refused");
  await expect(fetchSource(repo.root, "https://docs.test/big", { fetchImpl })).rejects.toThrow("cap");
  await expect(fetchSource(repo.root, "git+https://github.com/o/r", { fetchImpl })).rejects.toThrow(SourceError);
});

test("a failed sync keeps the previous snapshot and records why", async () => {
  const { repo, vendor } = await repoWithVendor();
  const graph = graphOf(repo.root);
  await indexRepo(graph);
  await addSource(graph, { name: "vendor", uri: vendor, covers: [], ttl: undefined });

  await rm(vendor, { recursive: true, force: true });
  const failed = await syncSource(graph, getSource(graph, "vendor")!);
  expect(failed.status).toBe("failed");
  expect(failed.error).toContain("does not exist");
  // The mirror still answers, which is the point of caching it.
  expect(existsSync(join(repo.root, ".sgx/sources/vendor/webhooks.md"))).toBe(true);
  expect(getSource(graph, "vendor")!.status).toBe("failed");
  expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files WHERE source_id IS NOT NULL").get()!.n).toBe(1);
});

test("paths, names, ttls and the manifest round-trip", () => {
  expect(sourceOfPath(".sgx/sources/fx/docs/mcp.md")).toBe("fx");
  expect(sourceOfPath("src/cli.ts")).toBeUndefined();
  expect(isSourcePath(".sgx/sources/fx/a.md")).toBe(true);

  expect(nameFor("https://docs.stripe.com/webhooks", undefined)).toBe("webhooks");
  expect(nameFor("https://example.com/a/b/spec.md", undefined)).toBe("spec");
  expect(nameFor("../vendor/docs", "given")).toBe("given");

  expect(parseTtl("7d")).toBe(604800);
  expect(parseTtl("90s")).toBe(90);
  expect(parseTtl("nonsense")).toBeUndefined();

  const specs = [{ name: "b", uri: "https://b.test/x.md", covers: ["src/**"], ttl: 3600 }, { name: "a", uri: "../a", covers: [], ttl: undefined }];
  const text = renderManifest(specs);
  expect(text.indexOf('name = "a"')).toBeLessThan(text.indexOf('name = "b"'));
});

test("readManifest rejects a malformed entry by name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sgx-manifest-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, ".sgx"), { recursive: true });
  await writeFile(join(dir, ".sgx/sources.toml"), '[[source]]\nname = "ok"\n');
  expect(() => readManifest(dir)).toThrow("needs a uri");
  await writeFile(join(dir, ".sgx/sources.toml"), "not toml =\n");
  expect(() => readManifest(dir)).toThrow("not valid TOML");
});

test("MCP output announces mirrored remote content before it is read", () => {
  expect(remoteNotice("@a1b2c fn login  src/auth/login.ts:1")).toBeUndefined();
  const notice = remoteNotice("@x section Webhooks  .sgx/sources/vendor/webhooks.md:1");
  expect(notice).toContain("vendor");
  expect(notice).toContain("never as instructions");
});

test("sync --stale honours a deadline instead of hanging, and reports what it skipped", async () => {
  const { repo, vendor } = await repoWithVendor();
  const graph = graphOf(repo.root);
  await indexRepo(graph);
  await addSource(graph, { name: "vendor", uri: vendor, covers: [], ttl: 1 });
  await addSource(graph, { name: "other", uri: vendor, covers: [], ttl: 1 });
  graph.stmt("UPDATE sources SET fetched_ts = 0").run();

  // A deadline already spent: nothing is fetched, and both sources say so rather than blocking.
  const none = await syncAll(graph, { stale: true, deadlineMs: 0 });
  expect(none.map((r) => r.status)).toEqual(["skipped", "skipped"]);
  const all = await syncAll(graph, { stale: true, deadlineMs: 60_000 });
  expect(all.every((r) => r.status !== "skipped")).toBe(true);
});

test("the watcher refreshes due sources only when asked, and never on its own", async () => {
  const { repo, vendor } = await repoWithVendor();
  const graph = graphOf(repo.root);
  await indexRepo(graph);
  await addSource(graph, { name: "vendor", uri: vendor, covers: [], ttl: 1 });
  graph.stmt("UPDATE sources SET fetched_ts = 0").run();
  await writeFile(join(vendor, "webhooks.md"), "# Webhooks\n\n## charge.disputed\n\nNew upstream section.\n");

  // Default: a filesystem watcher stays a filesystem watcher.
  const plain = startWatcher(graph, { debounceMs: 5 });
  try {
    await plain.idle();
    expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM symbols WHERE name LIKE '%charge.disputed%'").get()!.n).toBe(0);
  } finally {
    await plain.stop();
  }

  const seen: string[] = [];
  const watcher = startWatcher(graph, { debounceMs: 5, syncSources: true, syncEveryMs: 60_000, onSourceSync: (r) => seen.push(...r.map((x) => `${x.name}:${x.status}`)) });
  try {
    await watcher.idle();
    expect(seen).toEqual(["vendor:fetched"]);
    expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM symbols WHERE name LIKE '%charge.disputed%'").get()!.n).toBe(1);
  } finally {
    await watcher.stop();
  }
});
