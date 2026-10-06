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
 *
 * For Claude Code the hooks ride in the `sgx` plugin (`mod/`, docs/plugin.md), installed through the
 * checkout's own directory marketplace via the `claude` CLI; settings.json gets them only when the
 * plugin can't be installed. A directory marketplace loads the plugin in place, so edits to `mod/`
 * reach the next session without a reinstall.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { mergeCodex } from "./codex.ts";
import { mergeAgents } from "./fx.ts";
import { modDir, mergeMcp, mergeSettings, readJson, selfCommand, agentCommand, writeJson, type Json, dropMcp, type WiringMode } from "./init.ts";
import { resetLine, stripAgentsBlock, stripClaudeHooks, stripCodex, stripServer } from "./reset.ts";
import { writePluginSettings } from "./plugin.ts";
import { sgxHome } from "../workspace/registry.ts";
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
  /**
   * Runs `claude plugin …` to install the sgx mod. Defaults to the real CLI only when writing
   * under the real home, so a test that names `home` never touches the user's Claude Code.
   */
  claudeCli?: ClaudeCli | null;
}

/** Run `claude <args>`; `null` when there is no `claude` on PATH. */
export type ClaudeCli = (args: string[]) => { ok: boolean; output: string } | null;

export const realClaudeCli: ClaudeCli = (args) => {
  const bin = Bun.which("claude");
  if (!bin) return null;
  const r = Bun.spawnSync([bin, ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: r.exitCode === 0, output: `${r.stdout.toString()}${r.stderr.toString()}`.trim() };
};

export const MOD_PLUGIN = "sgx@sgx";

/**
 * Register the checkout as the `sgx` marketplace and install the sgx mod at user scope. Both
 * commands are idempotent, so a re-run reports the mod as already installed.
 */
export function installMod(cli: ClaudeCli, dir: string | null = modDir()): { result: GlobalInitResult; installed: boolean } {
  const file = `claude plugin ${MOD_PLUGIN}`;
  const no = (change: string) => ({ result: { file, changes: [change] }, installed: false });
  const marketplace = dir ? dirname(dir) : null;
  if (!marketplace || !existsSync(join(marketplace, ".claude-plugin", "marketplace.json"))) {
    return no("skipped: the sgx plugin ships only in an sgx checkout (mod/ plus .claude-plugin/marketplace.json); hooks go to settings.json instead");
  }
  const add = cli(["plugin", "marketplace", "add", marketplace]);
  if (!add) return no(`skipped: no \`claude\` on PATH, so hooks go to settings.json; for the plugin run \`claude plugin marketplace add ${marketplace}\` then \`claude plugin install ${MOD_PLUGIN}\` and \`sgx init --global\` again`);
  if (!add.ok) return no(`failed: claude plugin marketplace add: ${lastLine(add.output)}`);
  const install = cli(["plugin", "install", MOD_PLUGIN, "--scope", "user"]);
  if (!install?.ok) return no(`failed: claude plugin install: ${lastLine(install?.output ?? "")}`);
  return { result: { file, changes: /already installed/.test(install.output) ? [] : [`installed the sgx plugin: hooks and mod, loaded in place from ${dir}`] }, installed: true };
}

const lastLine = (text: string) => text.split("\n").filter(Boolean).at(-1) ?? "no output";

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
  const sgxDir = opts.home === undefined ? sgxHome() : join(home, ".sgx");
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
    // The `sgx` plugin carries the hooks (docs/plugin.md). Installed before settings.json is read,
    // since `claude plugin install` writes `enabledPlugins` there.
    const cli = opts.claudeCli === undefined ? (opts.home === undefined ? realClaudeCli : null) : opts.claudeCli;
    const plugin = cli ? installMod(cli) : null;
    results.push(...(plugin ? [plugin.result] : []));
    if (plugin?.installed) {
      writes.push({ path: sgxDir, write: async () => writePluginSettings(sgxDir, { wiring: mode, syncSources: !!opts.syncSources }, self) });
      await jsonMerge(paths.claudeSettings, (data) => {
        const moved = stripClaudeHooks(data);
        return moved ? [`removed ${moved} sgx hook${moved === 1 ? "" : "s"}: the sgx plugin runs them now`] : [];
      });
    } else {
      await jsonMerge(paths.claudeSettings, (data) => [...reset(opts.reset ? stripClaudeHooks(data) : 0), ...mergeSettings(data, self, wiring)]);
    }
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
