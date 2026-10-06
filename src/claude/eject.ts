/**
 * `sgx eject`: the reverse of `sgx init` — take sgx back out of the agent configuration and
 * remove the index (docs/eject.md). The strip helpers `init --reset` already has (reset.ts)
 * decide what is sgx's, so a hook, server or block that does not run sgx is left as it is.
 *
 * Beyond what `--reset` does, eject removes what only sgx would have created: the opencode
 * plugin (only when it carries sgx's mark), the shims, `.sgx/` itself and the `wiring` key in
 * sgx.json — and deletes a file left with nothing but sgx's entries, pruning the directories
 * sgx created for it. Global configuration is stripped the same way but never deleted: the
 * agent owns those files, and only the plugin file (which sgx generated whole) goes.
 */
import { existsSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { Command } from "../cli.ts";
import { parseFlags } from "../index/cli.ts";
import { updateConfigFile } from "../index/config.ts";
import { assertWithinHome, MOD_PLUGIN, realClaudeCli, type ClaudeCli } from "./global.ts";
import { sgxHome } from "../workspace/registry.ts";
import { assertWithinRepo, readJson, writeJson, type Json } from "./init.ts";
import { OPENCODE_PLUGIN_MARK } from "./opencode.ts";
import { resetLine, stripAgentsBlock, stripClaudeHooks, stripCodex, stripServer } from "./reset.ts";
import { SHELL_DIR, SHIM_DIR } from "./shims.ts";

export interface EjectResult {
  file: string;
  changes: string[];
}

/** Remove a directory only when it is empty, so sgx's `.claude`/`.codex`/`.opencode` go but a used one stays. */
function prune(dir: string): void {
  try { rmdirSync(dir); } catch { /* Not empty, or not ours to take. */ }
}

/** A file whose every entry went with sgx is deleted, not left empty; its directory may prune too. */
async function writeOrRemove(path: string, label: string, data: Json, removed: number): Promise<EjectResult> {
  const changes = resetLine(removed);
  if (removed > 0) {
    if (Object.keys(data).length === 0) {
      rmSync(path, { force: true });
      prune(dirname(path));
      changes.push("removed the file (nothing but sgx was in it)");
    } else {
      await writeJson(path, data);
    }
  }
  return { file: label, changes };
}

async function ejectJson(path: string, label: string, strip: (data: Json) => number): Promise<EjectResult> {
  if (!existsSync(path)) return { file: label, changes: [] };
  const data = await readJson(path, label);
  return writeOrRemove(path, label, data, strip(data));
}

/** Strip sgx's part of a text file; a file left with nothing else goes, as with the JSON ones. */
async function ejectText(path: string, label: string, strip: (text: string) => { text?: string; toml?: string; removed: number }): Promise<EjectResult> {
  if (!existsSync(path)) return { file: label, changes: [] };
  const stripped = strip(await readFile(path, "utf8"));
  const text = stripped.text ?? stripped.toml ?? "";
  const changes = resetLine(stripped.removed);
  if (stripped.removed > 0) {
    if (text.trim() === "") {
      rmSync(path, { force: true });
      prune(dirname(path));
      changes.push("removed the file (nothing but sgx was in it)");
    } else {
      await writeFile(path, text);
    }
  }
  return { file: label, changes };
}

/** The opencode plugin goes only when it is sgx's; anyone else's file there is left alone. */
async function ejectPlugin(path: string, label: string): Promise<EjectResult> {
  if (!existsSync(path)) return { file: label, changes: [] };
  if (!(await readFile(path, "utf8")).startsWith(OPENCODE_PLUGIN_MARK)) return { file: label, changes: [`left ${label} alone: it is not sgx's`] };
  rmSync(path, { force: true });
  prune(dirname(path));
  prune(dirname(dirname(path)));
  return { file: label, changes: ["removed the plugin"] };
}

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Strip sgx's hooks; an empty `hooks` object left behind goes too, so the file can leave outright. */
function stripSettings(data: Json): number {
  const removed = stripClaudeHooks(data);
  if (isObject(data.hooks) && Object.keys(data.hooks).length === 0) delete data.hooks;
  return removed;
}

/** Strip the `sgx` server; an empty server map left behind goes too. */
function stripServerMap(data: Json, key: "mcpServers" | "mcp" = "mcpServers"): number {
  const removed = stripServer(data, key);
  if (isObject(data[key]) && Object.keys(data[key]).length === 0) delete data[key];
  return removed;
}

export interface EjectOptions {
  claude?: boolean;
  codex?: boolean;
  fx?: boolean;
  opencode?: boolean;
  /** Remove `.sgx/` (the default) or leave the index for the next `sgx init` (--keep-index). */
  keepIndex?: boolean;
}

/**
 * Take sgx out of the repository's agent configuration. Every destination is validated before
 * the first write or delete, so a symlink pointing out of the repo leaves everything untouched.
 */
export async function ejectRepo(root: string, opts: EjectOptions = {}): Promise<EjectResult[]> {
  const all = !opts.claude && !opts.codex && !opts.fx && !opts.opencode;
  const want = { claude: all || !!opts.claude, codex: all || !!opts.codex, fx: all || !!opts.fx, opencode: all || !!opts.opencode };
  const paths = {
    mcp: join(root, ".mcp.json"),
    settings: join(root, ".claude", "settings.json"),
    codex: join(root, ".codex", "config.toml"),
    agents: join(root, "AGENTS.md"),
    opencode: join(root, "opencode.json"),
    plugin: join(root, ".opencode", "plugins", "sgx.js"),
    shims: [join(root, SHIM_DIR), join(root, SHELL_DIR)],
    index: join(root, ".sgx"),
  };
  await assertWithinRepo(root, [paths.mcp, paths.settings, paths.codex, paths.agents, paths.opencode, paths.plugin, ...paths.shims, paths.index]);

  const results: EjectResult[] = [];
  // Claude Code and fx share `.mcp.json`; fx and opencode share the `AGENTS.md` block.
  if (want.claude || want.fx || want.opencode) {
    results.push(await ejectJson(paths.mcp, ".mcp.json", (data) => stripServerMap(data)));
    results.push(await ejectText(paths.agents, "AGENTS.md", stripAgentsBlock));
  }
  if (want.claude) results.push(await ejectJson(paths.settings, ".claude/settings.json", stripSettings));
  if (want.codex) results.push(await ejectText(paths.codex, ".codex/config.toml", stripCodex));
  if (want.opencode) {
    results.push(await ejectJson(paths.opencode, "opencode.json", (data) => stripServerMap(data, "mcp")));
    results.push(await ejectPlugin(paths.plugin, ".opencode/plugins/sgx.js"));
  }

  // The shims and the index are sgx's alone, whatever agents were named.
  for (const dir of paths.shims) rmSync(dir, { recursive: true, force: true });
  if (!opts.keepIndex && existsSync(paths.index)) {
    rmSync(paths.index, { recursive: true, force: true });
    results.push({ file: ".sgx/", changes: ["removed the index"] });
  }
  // `wiring` is the one key init puts in sgx.json; the repository's own settings stay. A file
  // left with nothing in it — sgx.json exists only because init wrote the wiring — goes too.
  const configPath = join(root, "sgx.json");
  if (existsSync(configPath)) {
    let raw: Record<string, unknown> = {};
    try { raw = JSON.parse(readFileSync(configPath, "utf8")); } catch { /* A malformed file is not ours to take. */ }
    if (Object.keys(raw).length === 0 || (Object.keys(raw).length === 1 && "wiring" in raw)) rmSync(configPath, { force: true });
    else updateConfigFile(root, (r) => delete r.wiring);
  }
  return results;
}

export interface GlobalEjectOptions extends EjectOptions {
  /** The home directory to eject from; the real one unless a test names another. */
  home?: string;
  /** Runs `claude plugin …`; the real CLI only under the real home, as in `initGlobal`. */
  claudeCli?: ClaudeCli | null;
}

/** Uninstall the `sgx` plugin and its marketplace, and drop what `init --global` recorded for it. */
function ejectClaudePlugin(cli: ClaudeCli | null, sgxDir: string): EjectResult {
  const changes: string[] = [];
  for (const name of ["plugin.json", "plugin-command"]) {
    const path = join(sgxDir, name);
    if (existsSync(path)) {
      rmSync(path, { force: true });
      changes.push(`removed ${path}`);
    }
  }
  const out = cli?.(["plugin", "uninstall", MOD_PLUGIN, "--scope", "user"]);
  if (out?.ok) changes.push(`uninstalled ${MOD_PLUGIN}`);
  if (cli?.(["plugin", "marketplace", "remove", "sgx"])?.ok) changes.push("removed the sgx marketplace");
  return { file: `claude plugin ${MOD_PLUGIN}`, changes };
}

/**
 * Take sgx out of the agent configuration under `$HOME` — the same files `init --global` writes.
 * Entries are stripped, never the files: the agent owns those. The plugin file is the exception,
 * because sgx generated it whole; it goes only when it still carries sgx's mark.
 */
export async function ejectGlobal(opts: GlobalEjectOptions = {}): Promise<EjectResult[]> {
  const home = opts.home ?? homedir();
  const all = !opts.claude && !opts.codex && !opts.fx && !opts.opencode;
  const want = { claude: all || !!opts.claude, codex: all || !!opts.codex, fx: all || !!opts.fx, opencode: all || !!opts.opencode };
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
  const label = (path: string) => `~/${relative(home, path).replaceAll("\\", "/")}`;
  const stripJson = async (path: string, s: (data: Json) => number): Promise<EjectResult> => {
    const data = await readJson(path, label(path));
    const removed = s(data);
    if (removed > 0) await writeJson(path, data);
    return { file: label(path), changes: resetLine(removed) };
  };
  const stripText = async (path: string, s: (text: string) => { text?: string; toml?: string; removed: number }): Promise<EjectResult> => {
    const stripped = s(await readFile(path, "utf8"));
    if (stripped.removed > 0) await writeFile(path, stripped.text ?? stripped.toml ?? "");
    return { file: label(path), changes: resetLine(stripped.removed) };
  };
  const results: EjectResult[] = [];
  if (want.claude) {
    results.push(await stripJson(paths.claudeMcp, (data) => stripServerMap(data)));
    results.push(await stripJson(paths.claudeSettings, stripSettings));
    const cli = opts.claudeCli === undefined ? (opts.home === undefined ? realClaudeCli : null) : opts.claudeCli;
    results.push(ejectClaudePlugin(cli, opts.home === undefined ? sgxHome() : join(home, ".sgx")));
  }
  if (want.codex) results.push(await stripText(paths.codex, stripCodex));
  if (want.fx) {
    results.push(await stripJson(paths.fxMcp, (data) => stripServerMap(data)));
    results.push(await stripText(paths.fxAgents, stripAgentsBlock));
  }
  if (want.opencode) {
    results.push(await stripJson(paths.opencodeMcp, (data) => stripServerMap(data, "mcp")));
    results.push(await stripText(paths.opencodeAgents, stripAgentsBlock));
    results.push(await ejectPlugin(paths.opencodePlugin, label(paths.opencodePlugin)));
  }
  return results;
}

export const ejectCommand: Command = {
  summary: "take sgx back out of the agent configuration and remove .sgx/ (--claude, --codex, --fx, --opencode, --global; --keep-index leaves the index; only sgx's own entries go)",
  owner: "T7",
  async run(ctx) {
    const flags = parseFlags(ctx.args);
    const want = { claude: flags.bools.has("--claude"), codex: flags.bools.has("--codex"), fx: flags.bools.has("--fx"), opencode: flags.bools.has("--opencode") };
    let results: EjectResult[];
    try {
      results = flags.bools.has("--global")
        ? await ejectGlobal({ ...want })
        : await ejectRepo(ctx.root, { ...want, keepIndex: flags.bools.has("--keep-index") });
    } catch (err) {
      console.error(`sgx eject: ${err instanceof Error ? err.message : err}`);
      return 1;
    }
    if (ctx.json) {
      ctx.out(JSON.stringify({ root: ctx.root, results }));
      return 0;
    }
    const lines = results.flatMap((r) => (r.changes.length === 0 ? [] : r.changes.map((c) => `${r.file}: ${c}`)));
    ctx.out(lines.length > 0 ? lines.join("\n") : "nothing to eject (sgx was not wired here)");
    return 0;
  },
};
