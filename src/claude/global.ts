/**
 * `sgx init --global`: the same wiring as `--claude`, `--codex`, `--fx` and `--opencode`, written
 * once to the agent's own configuration under `$HOME` instead of to a repository. Every repository
 * the agent is opened in then has the sgx tools and the two hooks, with no per-repo `sgx init`.
 *
 * Three things differ from the repo-local installers:
 *
 * 1. The destinations are user-scoped: Claude Code reads MCP servers for every project from
 *    `~/.claude.json` (`mcpServers`) and hooks from `~/.claude/settings.json`; Codex reads
 *    `~/.codex/config.toml`; fx reads `~/.fx/mcp.json` and `~/.fx/AGENTS.md`; opencode reads
 *    `~/.config/opencode/opencode.json` and `~/.config/opencode/AGENTS.md`.
 * 2. `assertWithinRepo` cannot apply — there is no repo — so the guard is that every path is inside
 *    the home directory, checked before the first write.
 * 3. The hooks carry `--git-only`, because a global hook fires wherever an agent is started,
 *    including `$HOME` and scratch directories. See `docs/global-install.md`.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { mergeCodex } from "./codex.ts";
import { mergeAgents } from "./fx.ts";
import { mergeMcp, mergeSettings, readJson, selfCommand, agentCommand, writeJson, type Json, dropMcp, type WiringMode } from "./init.ts";
import { resetLine, stripAgentsBlock, stripClaudeHooks, stripCodex, stripServer } from "./reset.ts";
import { mergeOpencode, writeOpencodePlugin } from "./opencode.ts";

export interface GlobalInitResult {
  file: string;
  changes: string[];
}

export interface GlobalTargets {
  claude?: boolean;
  codex?: boolean;
  fx?: boolean;
  opencode?: boolean;
}

export interface GlobalOptions extends GlobalTargets {
  syncSources?: boolean;
  /** Claude Code's wiring (docs/transparent.md): push unless `--auto`, `--classic` or `--transparent`. */
  mode?: WiringMode;
  /** Take sgx's existing entries out first, so everything is written fresh (`--reset`). */
  reset?: boolean;
  /** The home directory to write under; the real one unless a test names another. */
  home?: string;
}

/** Fail unless the path is inside `home`, so a surprising `$HOME` never scatters files elsewhere. */
export function assertWithinHome(home: string, path: string): void {
  const rel = relative(resolve(home), resolve(path));
  if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error(`${path}: resolves outside ${home}; left untouched`);
  }
}

const readText = async (path: string): Promise<string> => (existsSync(path) ? await readFile(path, "utf8") : "");

async function writeText(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/**
 * Merge sgx into the agent configuration under `$HOME`. No flag means all four agents. Nothing is
 * written until every destination has been validated and parsed, so a malformed file leaves the
 * rest untouched.
 */
export async function initGlobal(opts: GlobalOptions = {}): Promise<GlobalInitResult[]> {
  const home = opts.home ?? homedir();
  const all = !opts.claude && !opts.codex && !opts.fx && !opts.opencode;
  const want = { claude: all || !!opts.claude, codex: all || !!opts.codex, fx: all || !!opts.fx, opencode: all || !!opts.opencode };
  const self = selfCommand();
  const mode = opts.mode ?? "push";
  const wiring = { syncSources: opts.syncSources, gitOnly: true, auto: mode === "auto", transparent: mode === "transparent", push: mode === "push" };

  const paths = {
    claudeMcp: join(home, ".claude.json"),
    claudeSettings: join(home, ".claude", "settings.json"),
    codex: join(home, ".codex", "config.toml"),
    fxMcp: join(home, ".fx", "mcp.json"),
    fxAgents: join(home, ".fx", "AGENTS.md"),
    opencodeMcp: join(home, ".config", "opencode", "opencode.json"),
    opencodeAgents: join(home, ".config", "opencode", "AGENTS.md"),
    opencodePlugin: join(home, ".config", "opencode", "plugins", "sgx.js"),
  };
  for (const [key, path] of Object.entries(paths)) {
    if (!want.claude && key.startsWith("claude")) continue;
    if (!want.codex && key === "codex") continue;
    if (!want.fx && key.startsWith("fx")) continue;
    if (!want.opencode && key.startsWith("opencode")) continue;
    assertWithinHome(home, path);
  }

  const writes: { path: string; write: () => Promise<void> }[] = [];
  const results: GlobalInitResult[] = [];
  const label = (path: string) => `~/${relative(home, path).replaceAll("\\", "/")}`;

  const jsonMerge = async (path: string, merge: (data: Json) => string[]) => {
    const data = await readJson(path, label(path));
    const changes = merge(data);
    if (changes.length > 0) writes.push({ path, write: () => writeJson(path, data) });
    results.push({ file: label(path), changes });
  };

  if (want.claude) {
    // Auto and transparent mode reach Claude Code through hooks alone: no sgx MCP server to load.
    const reset = (n: number) => (opts.reset ? resetLine(n) : []);
    await jsonMerge(paths.claudeMcp, (data) => {
      const cleared = opts.reset ? stripServer(data) : 0;
      return [...reset(cleared), ...(mode === "classic" ? mergeMcp(data, self) : dropMcp(data))];
    });
    await jsonMerge(paths.claudeSettings, (data) => [...reset(opts.reset ? stripClaudeHooks(data) : 0), ...mergeSettings(data, self, wiring)]);
  }
  if (want.codex) {
    const stripped = opts.reset ? stripCodex(await readText(paths.codex)) : { toml: await readText(paths.codex), removed: 0 };
    const merged = mergeCodex(stripped.toml, self, { syncSources: opts.syncSources, gitOnly: true });
    const changes = [...resetLine(stripped.removed), ...merged.changes];
    if (changes.length > 0) writes.push({ path: paths.codex, write: () => writeText(paths.codex, merged.toml) });
    results.push({ file: label(paths.codex), changes });
  }
  if (want.fx) {
    await jsonMerge(paths.fxMcp, (data) => [...resetLine(opts.reset ? stripServer(data) : 0), ...mergeMcp(data, self)]);
    const block = opts.reset ? stripAgentsBlock(await readText(paths.fxAgents)) : { text: await readText(paths.fxAgents), removed: 0 };
    const merged = mergeAgents(block.text, agentCommand(), { syncSources: opts.syncSources });
    const changes = [...resetLine(block.removed), ...merged.changes];
    if (changes.length > 0) writes.push({ path: paths.fxAgents, write: () => writeText(paths.fxAgents, merged.text) });
    results.push({ file: label(paths.fxAgents), changes });
  }
  if (want.opencode) {
    await jsonMerge(paths.opencodeMcp, (data) => [...resetLine(opts.reset ? stripServer(data, "mcp") : 0), ...mergeOpencode(data, self)]);
    const block = opts.reset ? stripAgentsBlock(await readText(paths.opencodeAgents)) : { text: await readText(paths.opencodeAgents), removed: 0 };
    const merged = mergeAgents(block.text, agentCommand(), { syncSources: opts.syncSources });
    const changes = [...resetLine(block.removed), ...merged.changes];
    if (changes.length > 0) writes.push({ path: paths.opencodeAgents, write: () => writeText(paths.opencodeAgents, merged.text) });
    results.push({ file: label(paths.opencodeAgents), changes });
    // The plugin writes itself, last: it only ever replaces a file that is already sgx's.
    const pluginPath = paths.opencodePlugin;
    writes.push({ path: pluginPath, write: async () => void results.push({ file: label(pluginPath), changes: await writeOpencodePlugin(pluginPath, label(pluginPath), self) }) });
  }

  for (const w of writes) await w.write();
  return results;
}
