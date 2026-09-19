import { rm } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "test", "fixtures", "flavors");
const binary = join(import.meta.dir, "..", "dist", "cairn");
const dbDir = join(root, ".cairn");

function run(args: string[]): string {
  const result = Bun.spawnSync([binary, ...args, "--root", root], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const stdout = result.stdout.toString();
  if (result.exitCode !== 0) throw new Error(`cairn ${args.join(" ")} failed (${result.exitCode})\n${result.stderr.toString()}${stdout}`);
  return stdout.trim();
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`e2e: ${message}`);
}

await rm(dbDir, { recursive: true, force: true });
try {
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

  console.log("e2e: flavor detection, enrichment, persistence, and queries passed");
} finally {
  await rm(dbDir, { recursive: true, force: true });
}
