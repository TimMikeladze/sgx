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

/**
 * Re-sign a compiled binary on macOS when its ad-hoc signature does not verify. Bun 1.4.0 sometimes
 * writes one that macOS rejects, and the kernel then kills the binary at launch (exit 137).
 */
export function adhocSign(outfile: string): void {
  if (process.platform !== "darwin") return;
  if (Bun.spawnSync(["codesign", "-v", outfile], { stdout: "ignore", stderr: "ignore" }).exitCode === 0) return;
  const r = Bun.spawnSync(["codesign", "-f", "-s", "-", outfile], { stdout: "ignore", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`codesign ${outfile}: ${r.stderr.toString().trim()}`);
}
