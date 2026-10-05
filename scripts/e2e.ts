import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { copyFixture, fixtureWithHistory } from "../test/helpers/repo.ts";
import { assert, binary, command, ensureBinary, env, project, service, sgxHome } from "./process.ts";

await ensureBinary();
const repo = await fixtureWithHistory();
const run = (args: string[], input?: string) => command([binary, ...args, "--root", repo.root], repo.root, input);
const pass = (step: string) => console.log(`PASS ${step}`);
try {
  // Classic wiring: the run below drives the MCP server over stdio, which auto mode does not install.
  await run(["init", "--claude", "--classic"]);
  assert((await Bun.file(join(repo.root, ".mcp.json")).json()).mcpServers.sgx, "init did not install MCP config");
  pass("init --claude --classic");
  const indexed = JSON.parse(await run(["index", "--json"]));
  assert(indexed.files > 0 && indexed.symbols > 0, "empty index");
  pass("index");
  const hits = JSON.parse(await run(["find", "login", "--json"]));
  const login = hits.find((h: { name: string }) => h.name === "login");
  assert(login?.handle, "login not found");
  pass("find");
  assert((await run(["outline", "src/auth/login.ts"])).includes("validate"), "outline missing symbols");
  pass("outline");
  assert((await run(["show", login.handle])).includes('throw new Error("invalid user")'), "show missing body");
  pass("show");
  assert((await run(["context", "fix login", "--budget", "1500"])).includes("login"), "context missing target");
  pass("context");
  const impact = JSON.parse(await run(["impact", login.handle, "--json"]));
  assert(impact.callers.length && impact.tests.length && impact.cochange.length, "impact missing callers, tests or history");
  pass("impact");
  assert((await run(["tests", login.handle])).includes("tests/"), "tests missing coverage");
  pass("tests");
  const status = JSON.parse(await run(["git", "status", "--json"]));
  // `init --claude` wrote .mcp.json and .claude/settings.json, so the tree is not clean here.
  assert(status.commits === 5 && status.branch === "main" && status.worktree.untracked.includes(".mcp.json"), "git status wrong");
  const log = JSON.parse(await run(["git", "log", "--json", "--limit", "3"]));
  assert(log.commits.length === 3 && log.commits[0].insertions > 0, "git log missing line counts");
  const owners = JSON.parse(await run(["git", "owners", "src/auth/login.ts", "--json"]));
  assert(owners.owners[0]?.commits === 4, "git owners wrong");
  pass("git status, log and owners");
  // Recorded responses on disk, so the end-to-end run never reaches the network.
  await Bun.write(
    join(repo.root, ".sgx", "github.json"),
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
  // Recorded judgements, so enrichment runs end to end without a key or a network.
  await Bun.write(join(repo.root, ".sgx", "semantic.json"), await Bun.file(join(project, "test", "fixtures", "semantic", "mini.json")).text());
  const enriched = JSON.parse(await run(["enrich", "--json"]));
  assert(enriched.judged > 10 && enriched.concepts > 1, `enrich produced nothing: ${JSON.stringify(enriched)}`);
  const vocab = JSON.parse(await run(["enrich", "--vocabulary", "--json"]));
  assert(vocab.concepts.some((c: { name: string }) => c.name === "auth"), "vocabulary is missing its base roles");
  const found = JSON.parse(await run(["where", "authentication and sessions", "--json"]));
  assert(found.concepts[0]?.concept === "auth" && found.hits.length > 0, "where found nothing");
  assert(found.hits.every((h: { confidence: number }) => h.confidence >= 0.35), "where returned low-confidence hits");
  const enrichStatus = JSON.parse(await run(["enrich", "--status", "--json"]));
  assert(enrichStatus.judged > 10 && enrichStatus.stale === 0, "enrich --status wrong");
  const estimate = JSON.parse(await run(["enrich", "--estimate", "--force", "--json"]));
  assert(estimate.inputTokens > 0 && estimate.usd >= 0, "enrich --estimate produced nothing");
  pass("enrich, vocabulary, cost estimate and concept lookup");

  const testsBefore = (await run(["tests", login.handle, "--no-refresh"])).split("\n").filter(Boolean).length;
  const edges = JSON.parse(await run(["enrich", "--edges", "--json"]));
  assert(edges.verdicts > 0 && edges.applied.dropped > 0, `precision pass changed nothing: ${JSON.stringify(edges)}`);
  const precision = JSON.parse(await run(["enrich", "--precision", "--json"]));
  assert(precision.judged === edges.verdicts && precision.droppable === edges.applied.dropped, "enrich --precision disagrees with the pass");
  // Verdicts are keyed by handle, so re-indexing must not resurrect a dropped edge.
  await run(["index", "--force"]);
  const testsAfter = (await run(["tests", login.handle, "--no-refresh"])).split("\n").filter(Boolean).length;
  assert(testsAfter <= testsBefore, "the precision pass added test files rather than removing them");
  pass("edge precision pass survives re-indexing");

  const synced = JSON.parse(await run(["github", "sync", "--json"]));
  assert(synced.pulls > 0 && synced.provider === "fixture", "github sync produced nothing");
  const prs = JSON.parse(await run(["github", "prs", "--json", "--state", "all", "--offline"]));
  const pr = JSON.parse(await run(["github", "pr", String(prs.pulls[0].number), "--json", "--offline"]));
  assert(pr.indexed.length > 0 && pr.symbols.length > 0 && pr.unindexed.length === 0, "pull request did not resolve into the graph");
  assert(pr.impact && pr.suggestedReviewers.length > 0, "pull request has no blast radius");
  pass("github sync, prs and pr blast radius");
  // Documents and SQL: a document that declares what it covers, and a schema whose foreign key
  // resolves into the graph like any other reference (docs/documents.md). Committed here, so the
  // edit below leaves the document behind — which is the whole point of the guard.
  await repo.write("db/schema.sql", "-- Account storage.\nCREATE TABLE accounts (id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL);\nCREATE TABLE sessions (id UUID PRIMARY KEY, account BIGINT REFERENCES accounts (id));\n");
  await repo.write("docs/auth.md", "---\ntitle: Auth design\nowner: platform\ncovers:\n  - src/auth/**\n  - db/schema.sql\n---\n\n# Auth\n\nSee [the store](../src/auth/store.ts).\n");
  await repo.commit("document auth", "2026-01-07T10:00:00Z");
  await run(["index"]);
  const sqlOutline = await run(["outline", "db/schema.sql"]);
  assert(sqlOutline.includes("accounts") && sqlOutline.includes("sessions"), "SQL outline missing tables");
  const sqlImpact = JSON.parse(await run(["impact", "accounts", "--json"]));
  assert(sqlImpact.callers.some((c: { path: string }) => c.path === "db/schema.sql"), "SQL foreign key did not resolve");
  const docList = JSON.parse(await run(["docs", "--json"]));
  assert(docList.length === 1 && docList[0].path === "docs/auth.md" && docList[0].covers >= 4, `docs did not list the covered files: ${JSON.stringify(docList)}`);
  const covering = JSON.parse(await run(["docs", "src/auth/login.ts", "--json"]));
  assert(covering.covering[0]?.path === "docs/auth.md", "docs did not report what documents a file");
  assert(JSON.parse(await run(["impact", login.handle, "--json"])).documents[0]?.path === "docs/auth.md", "impact missing documented by");
  pass("documents, SQL schema and the blast radius that includes prose");

  // Remote sources: mirrored outside the worktree, indexed like code, and never reconciled away.
  const vendor = join(repo.root, "..", `sgx-e2e-vendor-${process.pid}`);
  await mkdir(vendor, { recursive: true });
  try {
    await writeFile(join(vendor, "webhooks.md"), "# Webhooks\n\n## charge.succeeded\n\nFires when a charge completes.\n");
    const added = JSON.parse(await run(["source", "add", vendor, "--as", "vendor", "--covers", "src/auth/**", "--ttl", "7d", "--json"]));
    assert(added.status === "fetched" && added.files === 1, `source add did not fetch: ${JSON.stringify(added)}`);
    const found = JSON.parse(await run(["find", "charge.succeeded", "--json"]));
    assert(found[0]?.path === ".sgx/sources/vendor/webhooks.md", `mirrored source not searchable: ${JSON.stringify(found)}`);
    await run(["index", "--force"]);
    const listed = JSON.parse(await run(["source", "list", "--json"]));
    assert(listed.length === 1 && listed[0].files === 1, `a forced index disturbed the source: ${JSON.stringify(listed)}`);
    const unchanged = JSON.parse(await run(["source", "sync", "--json"]));
    assert(unchanged[0]?.status === "unchanged", `re-sync should be a no-op: ${JSON.stringify(unchanged)}`);
    // A TTL marks a source due; it schedules nothing. `--stale --quiet` is what a hook installs.
    const notDue = await run(["source", "sync", "--stale", "--quiet"]);
    assert(notDue.trim() === "", `--quiet should say nothing when nothing is due: ${notDue}`);
    const bounded = JSON.parse(await run(["source", "sync", "--stale", "--deadline", "10", "--json"]));
    assert(Array.isArray(bounded), "sync --deadline did not return results");
    await run(["source", "rm", "vendor"]);
    assert(JSON.parse(await run(["source", "list", "--json"])).length === 0, "source rm left rows behind");
    pass("remote source mirrored, indexed, left alone by a forced index, and removed");
  } finally {
    await rm(vendor, { recursive: true, force: true });
  }

  const path = "src/auth/login.ts";
  const original = await Bun.file(join(repo.root, path)).text();
  await repo.write(path, original.replace("opts: LoginOpts = {}", "opts: LoginOpts = {}, required: boolean"));
  const guard = await run(["check", "--diff"]);
  assert(guard.includes("signature-changed"), "guard missed stale callers");
  // The document covering src/auth/** was committed before this edit and is not in the change set.
  assert(guard.includes("stale-doc") && guard.includes("docs/auth.md"), `guard missed the document left behind:\n${guard}`);
  pass("check catches a signature change and a document left behind");
  const hook = JSON.parse(await run(["hook", "post-edit"], JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(repo.root, path) } })));
  assert(hook.hookSpecificOutput?.hookEventName === "PostToolUse" && hook.hookSpecificOutput.additionalContext.includes("signature-changed"), "invalid hook JSON");
  pass("post-edit hook JSON");
  // The companion map: seeded by init, decided into an ADR, frozen against edits, in the session digest.
  const seeded = JSON.parse(await run(["mindmap", "--json"]));
  assert(seeded.children.length > 0, "init did not seed the map");
  await run(["mindmap", "add", "Session store", "--kind", "decision", "--option", "Memory", "--option", "Redis", "--file", "src/auth/store.ts"]);
  assert((await run(["mindmap", "decide", "Session store", "Redis"])).includes("docs/decisions/session-store.md"), "decide wrote no record");
  await run(["mindmap", "add", "Login core", "--file", path]);
  await run(["mindmap", "freeze", "Login core"]);
  const denied = JSON.parse(await run(["hook", "pre-edit"], JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(repo.root, path) } })));
  assert(denied.hookSpecificOutput?.permissionDecision === "deny", "pre-edit let a frozen file through");
  await run(["mindmap", "unfreeze", "Login core"]);
  assert((await run(["hook", "session-start"], JSON.stringify({ source: "startup" }))).includes("sgx mindmap ·"), "session start has no map digest");
  assert((await Bun.file(join(repo.root, ".sgx", "map.json")).json()).nodes.length > 0, "map.json not written");
  pass("mindmap: seed, decision record, frozen edit refused, session digest, committed map.json");
  const watcher = service(["watch", "--json"], repo.root);
  try {
    const ready = JSON.parse((await watcher.until(s => /"event":"ready"[^\n]*\n/.test(s))).trim().split("\n")[0]!);
    await repo.write(path, original.replace('"invalid user"', '"invalid user from watcher"'));
    await watcher.until(s => s.includes('"event":"epoch"'));
    const feed = JSON.parse(await run(["changes", "--since", String(ready.epoch), "--json", "--no-refresh"]));
    assert(feed.epoch > ready.epoch && feed.changes.some((c: { path: string }) => c.path === path), "watch did not persist feed");
    pass("watch edit and change feed");
  } finally { await watcher.close(); }
  const client = new Client({ name: "sgx-e2e", version: "1" });
  const transport = new StdioClientTransport({ command: binary, args: ["mcp", "--root", repo.root], cwd: repo.root, env: env as Record<string, string>, stderr: "pipe" });
  try {
    await client.connect(transport, { timeout: 15_000 });
    assert(client.getServerVersion()?.name === "sgx", "MCP initialize failed");
    pass("MCP initialize over stdio");
    const { tools } = await client.listTools();
    for (const name of ["find", "flavors", "outline", "show", "context", "impact", "changes", "check", "git", "pr", "note", "lookup_candidates", "lookup_materialize"]) assert(tools.some(t => t.name === name), `missing MCP ${name}`);
    pass("MCP tools/list including structured lookup");
    const result = await client.callTool({ name: "find", arguments: { query: "login" } });
    assert(!result.isError && JSON.stringify(result.content).includes(login.handle), "MCP find failed");
    pass("MCP tools/call");
    const mapped = await client.callTool({ name: "mindmap", arguments: { action: "add", label: "E2E topic", symbols: [login.handle] } });
    assert(!mapped.isError && JSON.stringify((await client.callTool({ name: "mindmap", arguments: { action: "view" } })).content).includes("E2E topic"), "MCP mindmap failed");
    pass("MCP mindmap");
  } finally { await client.close(); }
  const ui = service(["ui", "--port", "0", "--json"], repo.root);
  try {
    const ready = JSON.parse((await ui.until(s => /"event":"ready"[^\n]*\n/.test(s))).trim().split("\n")[0]!);
    const response = await fetch(`${ready.url}/api/stats`, { signal: AbortSignal.timeout(5000) });
    const stats = await response.json() as { files: number };
    assert(response.ok && stats.files > 0, "UI stats failed");
    pass("UI /api/stats on an ephemeral port");
    const map = await (await fetch(`${ready.url}/api/map`, { signal: AbortSignal.timeout(5000) })).json() as { count: number; tree: { children: unknown[] } };
    assert(map.count > 0 && map.tree.children.length > 0, "UI /api/map empty");
    const page = await fetch(`${ready.url}/map`, { signal: AbortSignal.timeout(5000) });
    assert(page.ok && (await page.text()).includes("<html"), "UI /map page missing");
    pass("UI /api/map and the /map page");
  } finally { await ui.close(); }
} finally { await repo.cleanup(); }

// Two repositories in one workspace: registry, federated queries and the UI over both.
const one = await fixtureWithHistory();
const two = await fixtureWithHistory();
try {
  const reg = (args: string[]) => command([binary, ...args], one.root);
  await reg(["workspace", "add", "acme"]);
  await reg(["repo", "add", one.root, "--project", "platform", "--name", "one"]);
  await reg(["repo", "add", two.root, "--project", "platform", "--name", "two"]);
  const repos = JSON.parse(await reg(["repo", "list", "--json"]));
  assert(repos.repos.length === 2, "repo add did not register both repositories");
  await reg(["index", "--all"]);
  await reg(["repo", "link"]);
  const found = JSON.parse(await reg(["find", "login", "--all", "--json"]));
  assert(new Set(found.hits.map((h: { repo: string }) => h.repo)).size === 2, "federated find did not answer from both repositories");
  const stats = JSON.parse(await reg(["stats", "--all", "--json"]));
  assert(stats.totals.repos === 2 && stats.totals.files > 0, "federated stats wrong");
  const only = JSON.parse(await reg(["stats", "--repo", "two", "--json"]));
  assert(only.root === two.root, "--repo did not narrow to one repository");
  const overview = JSON.parse(await reg(["workspace", "show", "--json"]));
  assert(overview.repos.length === 2 && overview.workspace === "acme", "workspace show wrong");
  pass("workspace, projects, repositories and federated queries");

  const ui = service(["ui", "--port", "0", "--json", "--all"], one.root);
  try {
    const ready = JSON.parse((await ui.until(s => /"event":"ready"[^\n]*\n/.test(s))).trim().split("\n")[0]!);
    assert(ready.repos.length === 2, "UI did not serve both repositories");
    const list = await (await fetch(`${ready.url}/api/repos`, { signal: AbortSignal.timeout(5000) })).json() as { repos: { slug: string }[] };
    assert(list.repos.length === 2, "/api/repos wrong");
    const scoped = await (await fetch(`${ready.url}/api/stats?repo=two`, { signal: AbortSignal.timeout(5000) })).json() as { root: string };
    assert(scoped.root === two.root, "/api/stats?repo= did not switch repositories");
    pass("UI serves a whole workspace");
  } finally { await ui.close(); }
} finally {
  await one.cleanup();
  await two.cleanup();
}

// Preserve the ecosystem regression coverage, also isolated from checked-in fixtures.
const flavorsRepo = await copyFixture("flavors");
try {
  await flavorsRepo.commit("flavor fixture");
  const run = (args: string[]) => {
    const result = Bun.spawnSync([binary, ...args, "--root", flavorsRepo.root], { cwd: flavorsRepo.root, env, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    assert(result.exitCode === 0, result.stderr.toString());
    return result.stdout.toString().trim();
  };
  run(["index"]);

  const report = JSON.parse(run(["flavors", "--json", "--no-refresh"])) as {
    packages: { root: string; flavors: { id: string }[] }[];
  };
  const flavors = new Map(report.packages.map((pkg) => [pkg.root, pkg.flavors.map((flavor) => flavor.id)]));
  assert(flavors.get(".")?.join(",") === "graphql,htmx", "root GraphQL/HTMX flavors were not detected");
  assert(flavors.get("apps/web")?.join(",") === "nextjs,react", "Next.js/React web flavors were not detected");
  assert(flavors.get("apps/api")?.join(",") === "fastapi", "FastAPI flavor was not detected");

  const route = run(["find", "GET /users/:id", "--no-refresh"]);
  assert(route.includes("GET /users/:id"), "FastAPI route symbol was not queryable");
  const operation = run(["find", "GetUser", "--no-refresh"]);
  assert(operation.includes("operation") && operation.includes("GetUser"), "GraphQL operation was not queryable");
  const page = run(["outline", "apps/web/app/page.tsx", "--no-refresh"]);
  assert(page.includes("page /"), "nested Next.js page enrichment was not queryable");
  const proxy = run(["find", "proxy", "--no-refresh"]);
  assert(proxy.includes("proxy proxy /"), "nested Next.js proxy enrichment was not queryable");

  const map = run(["map", "--budget", "700", "--no-refresh"]);
  assert(map.includes("flavors:"), "repo map omitted its flavor summary");
  assert(map.includes("Next.js 15.2.1") && map.includes("FastAPI 0.115.0"), "repo map omitted package flavors");
  assert(map.includes("framework:") && map.includes("routes 1") && map.includes("operations 1"), "repo map omitted framework counts");

  pass("flavor detection, enrichment, persistence, and queries");
} finally { await flavorsRepo.cleanup(); }

await rm(sgxHome, { recursive: true, force: true });
