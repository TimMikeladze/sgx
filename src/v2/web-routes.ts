/**
 * The web UI's static routes. Bun applies the Tailwind plugin to an HTML import only through the
 * bunfig.toml of the current directory, which is the user's repository, not sgx's. So from source
 * the UI is built here, in-process, with the plugin passed explicitly (about 0.2s). The npm package
 * has no Tailwind or React (dev dependencies): it ships the bundle `bun run build-ui` writes to
 * dist-web/ on pack, and serves that. The compiled binary keeps the HTML import, which
 * `bun build --compile` bundles with the plugin at build time (scripts/build.ts).
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

type Routes = Record<string, Response | Bun.HTMLBundle>;

/** Where `bun run build-ui` writes the bundle the npm package serves. */
export const PREBUILT_UI = join(import.meta.dir, "..", "..", "dist-web");

/** Build the UI from src/v2/web/ with the Tailwind plugin; null when the plugin isn't installed. */
export async function buildUI(outdir?: string): Promise<Bun.BuildOutput | null> {
  // A computed specifier keeps the bundler from pulling Tailwind's native scanner into the binary.
  const plugin = "bun-plugin-tailwind";
  const tailwind = await import(plugin).then((m) => m.default as Bun.BunPlugin, () => null);
  if (!tailwind) return null;
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "web", "index.html")], target: "browser", plugins: [tailwind], minify: true, publicPath: "/", outdir });
  if (!built.success) throw new AggregateError(built.logs, "sgx: the web UI failed to build");
  return built;
}

function route(routes: Routes, path: string, body: ArrayBuffer, type: string): void {
  const headers = { "content-type": type, "cache-control": path.endsWith(".html") ? "no-store" : "public, max-age=31536000, immutable" };
  routes[path === "/index.html" ? "/" : path] = new Response(body, { headers });
}

export async function uiRoutes(): Promise<Routes> {
  if (import.meta.url.includes("/$bunfs/")) return { "/": (await import("./web/index.html")).default };
  const routes: Routes = {};
  // From a checkout the plugin is installed, so a stale dist-web/ is never served.
  const built = await buildUI();
  if (built) {
    for (const out of built.outputs) route(routes, out.path.replace(/^\.\//, "/"), await out.arrayBuffer(), out.type);
    return routes;
  }
  if (!existsSync(join(PREBUILT_UI, "index.html"))) throw new Error(`sgx: no web UI: ${PREBUILT_UI} is missing and bun-plugin-tailwind is not installed`);
  for (const name of readdirSync(PREBUILT_UI, { recursive: true, encoding: "utf8" })) {
    const file = Bun.file(join(PREBUILT_UI, name));
    if (!(await file.exists())) continue; // a directory
    route(routes, `/${name.split("\\").join("/")}`, await file.arrayBuffer(), file.type);
  }
  return routes;
}
