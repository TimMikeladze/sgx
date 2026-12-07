/**
 * Bundle the web UI into dist-web/ for the npm package, which has no Tailwind or React to build it
 * with. Runs on `prepack`, so `npm publish` and `bun pm pack` both ship a fresh one.
 */
import { rmSync } from "node:fs";
import { relative } from "node:path";
import { buildUI, PREBUILT_UI } from "../src/v2/web-routes.ts";

rmSync(PREBUILT_UI, { recursive: true, force: true });
const built = await buildUI(PREBUILT_UI);
if (!built) {
  console.error("build-ui: bun-plugin-tailwind is not installed; run bun install");
  process.exit(1);
}
console.log(`built ${relative(process.cwd(), PREBUILT_UI)} (${built.outputs.length} files)`);
