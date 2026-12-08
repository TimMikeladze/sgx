import tailwind from "bun-plugin-tailwind";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { adhocSign } from "./build-plugins.ts";

const root = join(import.meta.dir, "..");

/**
 * Entrypoints of the compiled binary: the CLI, the parse worker and the index worker (so Bun Workers run inside the
 * binary). The UI is embedded through the HTML import in src/v2/server.ts, bundled with Tailwind.
 */
const entrypoints = [join(root, "src/cli.ts")];
for (const optional of ["src/parse/worker.ts", "src/index/worker.ts"]) {
  const p = join(root, optional);
  if (existsSync(p)) entrypoints.push(p);
}

mkdirSync(join(root, "dist"), { recursive: true });

const result = await Bun.build({
  entrypoints,
  compile: { outfile: join(root, "dist/sgx") },
  plugins: [tailwind],
  // Minified: the UI bundle and the CLI are ~10 MB of JS before it and ~5 MB less after, against a
  // binary whose other 74 MB (Bun runtime, tree-sitter grammars) no build flag can shrink. The cost
  // is mangled names in stack traces; hooks and the CLI report `err.message`, so little is lost.
  minify: true,
  sourcemap: "none",
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
adhocSign(join(root, "dist/sgx"));
console.log(`built ${join("dist", "sgx")}`);
