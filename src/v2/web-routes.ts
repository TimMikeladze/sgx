/**
 * The web UI's static routes. Bun applies the Tailwind plugin to an HTML import only through the
 * bunfig.toml of the current directory, which is the user's repository, not sgx's. So from source
 * or an installed package the UI is built here, in-process, with the plugin passed explicitly
 * (about 0.2s). The compiled binary keeps the HTML import, which `bun build --compile` bundles with
 * the plugin at build time (scripts/build.ts).
 */
import { join } from "node:path";

type Routes = Record<string, Response | Bun.HTMLBundle>;

export async function uiRoutes(): Promise<Routes> {
  if (import.meta.url.includes("/$bunfs/")) return { "/": (await import("./web/index.html")).default };
  // A computed specifier keeps the bundler from pulling Tailwind's native scanner into the binary.
  const plugin = "bun-plugin-tailwind";
  const tailwind = (await import(plugin)).default as Bun.BunPlugin;
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "web", "index.html")], target: "browser", plugins: [tailwind], minify: true, publicPath: "/" });
  if (!built.success) throw new AggregateError(built.logs, "sgx: the web UI failed to build");
  const routes: Routes = {};
  for (const out of built.outputs) {
    const path = out.path.replace(/^\.\//, "/");
    const headers = { "content-type": out.type, "cache-control": path.endsWith(".html") ? "no-store" : "public, max-age=31536000, immutable" };
    routes[path === "/index.html" ? "/" : path] = new Response(await out.arrayBuffer(), { headers });
  }
  return routes;
}
