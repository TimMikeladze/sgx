/**
 * `sgx init --opencode`: wiring for opencode (https://opencode.ai, `anomalyco/opencode`), the
 * terminal coding agent. See docs/opencode.md for what was verified against the docs and the
 * published config schema.
 *
 * opencode reads MCP servers from `opencode.json` at the repository root, under an `mcp` map whose
 * local entries are `{ type: "local", command: [...], enabled: true }` — one argv array, not a
 * command/args pair. A local server there connects with no approval step, so unlike `--fx` there is
 * no note to print.
 *
 * opencode has no command hooks: its lifecycle hooks (`session.created`, `file.edited`, …) are
 * in-process TypeScript plugin handlers, and nothing in the config schema names a command to run on
 * one — and a plugin that spawned `sgx hook` would have nowhere documented to put the hook's
 * `additionalContext` in front of the model. So, as with fx, what the hooks do becomes the shared
 * `AGENTS.md` block, which opencode reads natively as its rules file. Weaker than a hook, and said
 * plainly.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mergeAgents } from "./fx.ts";
import { assertWithinRepo, readJson, selfCommand, writeJson, type Json } from "./init.ts";

/** The `mcp` entry sgx writes, and the timeout the Codex installer also allows for startup. */
export const OPENCODE_TIMEOUT_MS = 30_000;

/** Add the `sgx` server to `opencode.json` data. Returns what changed; an existing `sgx` entry is kept as it is. */
export function mergeOpencode(config: Json, self = selfCommand()): string[] {
  const mcp = (config.mcp ?? (config.mcp = {})) as Json;
  if (typeof mcp !== "object" || Array.isArray(mcp)) throw new Error("opencode.json: mcp is not an object; left untouched");
  if ("sgx" in mcp) return [];
  mcp.sgx = { type: "local", command: [self.command, ...self.args, "mcp"], enabled: true, timeout: OPENCODE_TIMEOUT_MS };
  return [`added mcp.sgx → ${[self.command, ...self.args, "mcp"].join(" ")}`];
}

export interface OpencodeInitResult {
  file: string;
  changes: string[];
}

/** Merge sgx into the repo's `opencode.json` and `AGENTS.md`; never overwrites, never leaves the repo. */
export async function initOpencode(root: string, opts: { syncSources?: boolean } = {}): Promise<OpencodeInitResult[]> {
  const configPath = join(root, "opencode.json");
  const agentsPath = join(root, "AGENTS.md");
  // Validate both destinations, including dangling links, before any write.
  await assertWithinRepo(root, [configPath, agentsPath]);
  // Parse both before writing either, so a bad file aborts with nothing changed.
  const config = await readJson(configPath, "opencode.json");
  const agents = existsSync(agentsPath) ? await readFile(agentsPath, "utf8") : "";
  const configChanges = mergeOpencode(config);
  const merged = mergeAgents(agents, selfCommand(), opts);
  if (configChanges.length > 0) await writeJson(configPath, config);
  if (merged.changes.length > 0) await writeFile(agentsPath, merged.text);
  return [
    { file: "opencode.json", changes: configChanges },
    { file: "AGENTS.md", changes: merged.changes },
  ];
}
