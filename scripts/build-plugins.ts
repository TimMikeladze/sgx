import { join } from "node:path";

/** Cosmos.gl imports gl-bench's ESM default, but gl-bench's browser field points Bun at a UMD file. */
export function cosmosGlCompat(root: string) {
  return {
    name: "cosmos-gl-bench-esm",
    setup(build: import("bun").PluginBuilder) {
      build.onResolve({ filter: /^gl-bench$/ }, () => ({ path: join(root, "node_modules/gl-bench/dist/gl-bench.module.js") }));
    },
  };
}

