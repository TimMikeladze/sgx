import { mkdirSync } from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

/**
 * Entrypoints of the compiled binary. Later tasks append: the parse worker
 * (src/parse/worker.ts) so Bun Workers run inside the binary, and the UI
 * (src/ui/web/index.html) so it is embedded.
 */
const entrypoints = [join(root, "src/cli.ts")];
for (const optional of ["src/parse/worker.ts"]) {
  const p = join(root, optional);
  if (existsSync(p)) entrypoints.push(p);
}

mkdirSync(join(root, "dist"), { recursive: true });

const result = await Bun.build({
  entrypoints,
  compile: { outfile: join(root, "dist/cairn") },
  minify: false,
  sourcemap: "none",
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`built ${join("dist", "cairn")}`);
