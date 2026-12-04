/**
 * Loaded before every test file (bunfig.toml `[test] preload`). Tests never reach a model: distill and
 * ask --explain take a stand-in completer, and a key in the developer's shell must not change that.
 * They never write the developer's project list either (src/v2/projects.ts).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const key of ["ANTHROPIC_API_KEY"]) delete process.env[key];
process.env.SGX_CONFIG_DIR = mkdtempSync(join(tmpdir(), "sgx-config-"));
