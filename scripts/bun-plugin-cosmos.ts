/** `sgx ui` from source bundles the page with bunfig's `[serve.static]` plugins; the same gl-bench fix the build uses. */
import { join } from "node:path";
import { cosmosGlCompat } from "./build-plugins.ts";

export default cosmosGlCompat(join(import.meta.dir, ".."));
