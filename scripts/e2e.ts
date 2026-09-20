import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { copyFixture, fixtureWithHistory } from "../test/helpers/repo.ts";
import { assert, binary, command, ensureBinary, env, service } from "./process.ts";

await ensureBinary();
const repo = await fixtureWithHistory();
const run = (args: string[], input?: string) => command([binary, ...args, "--root", repo.root], repo.root, input);
const pass = (step: string) => console.log(`PASS ${step}`);
try {
  await run(["init", "--claude"]);
  assert((await Bun.file(join(repo.root, ".mcp.json")).json()).mcpServers.sgx, "init did not install MCP config");
  pass("init --claude");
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
  const path = "src/auth/login.ts";
  const original = await Bun.file(join(repo.root, path)).text();
  await repo.write(path, original.replace("opts: LoginOpts = {}", "opts: LoginOpts = {}, required: boolean"));
  assert((await run(["check", "--diff"])).includes("signature-changed"), "guard missed stale callers");
  pass("check catches signature change");
  const hook = JSON.parse(await run(["hook", "post-edit"], JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(repo.root, path) } })));
  assert(hook.hookSpecificOutput?.hookEventName === "PostToolUse" && hook.hookSpecificOutput.additionalContext.includes("signature-changed"), "invalid hook JSON");
  pass("post-edit hook JSON");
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
    for (const name of ["find", "flavors", "outline", "show", "context", "impact", "changes", "check", "note", "lookup_candidates", "lookup_materialize"]) assert(tools.some(t => t.name === name), `missing MCP ${name}`);
    pass("MCP tools/list including structured lookup");
    const result = await client.callTool({ name: "find", arguments: { query: "login" } });
    assert(!result.isError && JSON.stringify(result.content).includes(login.handle), "MCP find failed");
    pass("MCP tools/call");
  } finally { await client.close(); }
  const ui = service(["ui", "--port", "0", "--json"], repo.root);
  try {
    const ready = JSON.parse((await ui.until(s => /"event":"ready"[^\n]*\n/.test(s))).trim().split("\n")[0]!);
    const response = await fetch(`${ready.url}/api/stats`, { signal: AbortSignal.timeout(5000) });
    const stats = await response.json() as { files: number };
    assert(response.ok && stats.files > 0, "UI stats failed");
    pass("UI /api/stats on an ephemeral port");
  } finally { await ui.close(); }
} finally { await repo.cleanup(); }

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
