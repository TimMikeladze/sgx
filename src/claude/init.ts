import { existsSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Command } from "../cli.ts";
import { openGraph } from "../db/graph.ts";
import { loadMapFile, saveMapFile } from "../map/policy.ts";
import { openRepoMap } from "../map/scope.ts";
import { seedMap } from "../map/seed.ts";
import { indexRepo } from "../index/indexer.ts";
import { parseFlags, renderIndexResult } from "../index/cli.ts";
import { loadConfig, setWiring } from "../index/config.ts";
import { initCodex, type CodexInitResult } from "./codex.ts";
import { FX_START, initFx, type FxInit } from "./fx.ts";
import { resetLine, stripClaudeHooks, stripServer } from "./reset.ts";
import { initGlobal, type GlobalInitResult } from "./global.ts";
import { initOpencode, type OpencodeInitResult } from "./opencode.ts";

export type Json = Record<string, unknown>;

/** How to run this sgx again: the compiled binary itself, or bun plus this checkout's entry when run from source. */
export function selfCommand(): { command: string; args: string[] } {
  const exec = process.execPath;
  if (/^bun(\.exe)?$/i.test(basename(exec))) return { command: exec, args: [resolve(import.meta.dir, "../cli.ts")] };
  return { command: exec, args: [] };
}

/**
 * How an agent should type sgx: plain `sgx` when the `sgx` on PATH is this same sgx (the compiled
 * binary, or this checkout's `dist/sgx` when run from source), else selfCommand's absolute form. One
 * word cannot be broken the way `SGX="bun cli.ts"; $SGX search` is: zsh does not split a variable, so
 * that line runs a file named "bun cli.ts" and fails. Hooks and the MCP entry keep selfCommand.
 */
export function agentCommand(path: string | null = Bun.which("sgx")): { command: string; args: string[] } {
  const self = selfCommand();
  if (!path) return self;
  try {
    const onPath = realpathSync(path);
    const ours = self.args.length ? resolve(import.meta.dir, "../..") + "/" : realpathSync(self.command);
    if (self.args.length ? onPath.startsWith(ours) : onPath === ours) return { command: "sgx", args: [] };
  } catch {
    // An unreadable PATH entry is not ours.
  }
  return self;
}

export const shellQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parsed JSON object of an existing file, `{}` when absent; throws with the file named when it is not an object. */
export async function readJson(path: string, label: string): Promise<Json> {
  if (!existsSync(path)) return {};
  const text = await readFile(path, "utf8");
  if (text.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`${label} is not valid JSON (${err instanceof Error ? err.message : err}); left untouched`);
  }
  if (!isObject(value)) throw new Error(`${label} is not a JSON object; left untouched`);
  return value;
}

export async function writeJson(path: string, value: Json): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * How sgx meets the agent: `push` (the default: the graph's answers arrive unasked before an edit
 * and after a read, and nothing is ever refused), `auto` (push plus the guard, which denies a grep
 * over indexed code once the session turns wide), `transparent` (never escalates) or `classic`
 * (MCP tools, routing, map). Push is the default because, measured on a 9,000-file repository, a
 * denial costs a turn and unasked structure does not (the agent-harness plan §4, removed in 14587b2).
 */
export type WiringMode = "push" | "auto" | "transparent" | "classic";

/** The mode a `sgx init` flag asks for, or undefined when none was given. */
export const flagMode = (flags: { bools: Set<string> }): WiringMode | undefined =>
  flags.bools.has("--classic") ? "classic" : flags.bools.has("--transparent") ? "transparent" : flags.bools.has("--auto") ? "auto" : undefined;

/** The mode for this repository: the flag, else what sgx.json remembers from the last flag, else push. */
export const modeOf = (flags: { bools: Set<string> }, root?: string): WiringMode => flagMode(flags) ?? (root ? loadConfig(root).wiring : undefined) ?? "push";

/**
 * Remove sgx's MCP server from `.mcp.json`-shaped data: in auto and transparent mode the agent is
 * never sent sgx's tools, whose schemas were most of the classic mode's fixed cost. Only an entry
 * that runs sgx is removed.
 */
export function dropMcp(config: Json): string[] {
  const servers = config.mcpServers;
  if (!isObject(servers) || !isObject(servers.sgx)) return [];
  const entry = servers.sgx as Json;
  const command = [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])].map(String).join(" ");
  if (!/sgx|cli\.ts/.test(command)) return [];
  delete servers.sgx;
  return ["removed mcpServers.sgx (sgx answers through hooks now; `sgx init --claude --classic` puts it back)"];
}

/**
 * Add the `sgx` server to `.mcp.json` data. An existing `sgx` entry is kept as it is, except that a
 * server-wide `alwaysLoad: true` (which earlier versions wrote) is removed: it loads all twenty
 * tools at session start and overrides the server's own per-tool marks, which load only the four an
 * agent needs before its first search (`ALWAYS_LOADED`). An explicit `alwaysLoad: false` stays.
 */
export function mergeMcp(config: Json, self = selfCommand()): string[] {
  const servers = config.mcpServers ?? (config.mcpServers = {});
  if (!isObject(servers)) throw new Error(".mcp.json: mcpServers is not an object; left untouched");
  const existing = servers.sgx;
  if (existing !== undefined) {
    if (!isObject(existing) || existing.alwaysLoad !== true) return [];
    delete existing.alwaysLoad;
    return ["removed mcpServers.sgx.alwaysLoad (sgx marks the tools to load up front itself)"];
  }
  servers.sgx = { type: "stdio", command: self.command, args: [...self.args, "mcp"] };
  return [`added mcpServers.sgx → ${[self.command, ...self.args, "mcp"].map(shellQuote).join(" ")}`];
}

export interface HookSpec {
  event: string;
  matcher?: string;
  sub: string;
  /** Takes `--transparent` in transparent mode (docs/transparent.md). */
  modal?: boolean;
  /** The guard itself, left out in push mode. */
  guard?: boolean;
  /** Only useful with the MCP server, so left out in transparent mode. */
  mcpOnly?: boolean;
  /** The command's arguments; `hook <sub>` unless given. */
  args?: string[];
  /** Installed only when `sgx init --sync-sources` asks for it. */
  optional?: boolean;
}

/**
 * `source sync --stale --quiet --deadline 10` is the one hook that reaches the network, which is
 * why it is opt-in and bounded: ten seconds, only sources past their TTL, and silent unless
 * something changed or failed. Everything else here is offline by construction.
 */
export const SYNC_ARGS = ["source", "sync", "--stale", "--quiet", "--deadline", "10"];

/** The tools the guard decides: the shell, and the built-in search, list and read tools. */
export const GUARD_MATCHER = "Bash|Grep|Glob|Read";
/** sgx's own MCP tools, for the trace. */
export const TRACE_MATCHER = "mcp__sgx__.*";

export const HOOKS: HookSpec[] = [
  { event: "SessionStart", sub: "session-start", modal: true },
  { event: "PostToolUse", matcher: "Edit|Write|MultiEdit", sub: "post-edit" },
  // Push, not pull (the agent-harness plan §4, removed in 14587b2): callers, tests and
  // co-change partners before an edit; what the graph says is read next after a read.
  { event: "PreToolUse", matcher: "Edit|Write|MultiEdit", sub: "pre-edit" },
  { event: "PostToolUse", matcher: "Read", sub: "post-read" },
  // The routing rule, enforced: a grep over indexed code is redirected to sgx (docs/guard.md).
  { event: "PreToolUse", matcher: GUARD_MATCHER, sub: "pre-tool", modal: true, guard: true },
  // Silent unless `sgx trace on`: then each sgx call is named in the UI with what it returned.
  { event: "PostToolUse", matcher: TRACE_MATCHER, sub: "post-tool", mcpOnly: true },
  { event: "SessionStart", sub: "source-sync", args: SYNC_ARGS, optional: true },
  // A prompt pasted from an earlier session is traced back to it (docs/recall.md).
  { event: "UserPromptSubmit", sub: "prompt", modal: true },
  // An sgx call that never ran (a bad path, a command kept in a shell variable) is named, with the
  // form that works, before the agent falls back to grep.
  { event: "PostToolUse", matcher: "Bash", sub: "post-shell" },
  { event: "PostToolUseFailure", matcher: "Bash", sub: "post-shell" },
];

const commandsOf = (entry: unknown): string[] =>
  isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks.flatMap((h) => (isObject(h) && typeof h.command === "string" ? [h.command] : [])) : [];

/** Add the two hooks to `.claude/settings.json` data. A hook already running `sgx hook <sub>` is left alone. */
export function mergeSettings(config: Json, self = selfCommand(), opts: { syncSources?: boolean; gitOnly?: boolean; transparent?: boolean; auto?: boolean; push?: boolean } = {}): string[] {
  const hooks = config.hooks ?? (config.hooks = {});
  if (!isObject(hooks)) throw new Error(".claude/settings.json: hooks is not an object; left untouched");
  const changes: string[] = [];
  // Push mode has no guard: a guard hook left by auto, transparent or classic wiring comes out,
  // since keeping it would keep the denials the mode exists to avoid.
  if (opts.push) {
    for (const [event, list] of Object.entries(hooks)) {
      if (!Array.isArray(list)) continue;
      const kept = list.filter((e) => !commandsOf(e).some((c) => c.includes("hook pre-tool") && /sgx|cli\.ts/.test(c)));
      if (kept.length !== list.length) {
        hooks[event] = kept;
        changes.push(`hooks.${event}: removed the guard (push mode refuses nothing; \`sgx init --claude --auto\` puts it back)`);
      }
    }
  }
  for (const spec of HOOKS) {
    if (spec.optional && !opts.syncSources) continue;
    const lean = opts.transparent || opts.auto || opts.push;
    if (spec.mcpOnly && lean) continue;
    if (spec.guard && opts.push) continue;
    const list = hooks[spec.event] ?? (hooks[spec.event] = []);
    if (!Array.isArray(list)) throw new Error(`.claude/settings.json: hooks.${spec.event} is not an array; left untouched`);
    // The prompt hook only has a mode to take in auto (it makes a session wide); the others take either.
    // Push mode's hooks run as transparent ones do: no routing lines, no map at session start.
    const flag = opts.auto ? "--auto" : (opts.transparent || opts.push) && spec.sub !== "prompt" ? "--transparent" : "";
    const transparent = flag && spec.modal ? [flag] : [];
    const args = spec.args ?? ["hook", spec.sub, ...(opts.gitOnly ? ["--git-only"] : []), ...transparent];
    const marker = spec.args ? "source sync --stale" : `hook ${spec.sub}`;
    const existing = list.flatMap((e) => (isObject(e) && Array.isArray(e.hooks) ? e.hooks : [])).find((h) => isObject(h) && typeof h.command === "string" && h.command.includes(marker) && /sgx|cli\.ts/.test(h.command)) as Json | undefined;
    // An sgx hook already there is kept, except that `--transparent` switches its mode in place.
    // An sgx hook already there is kept, except that a mode flag switches it in place.
    if (existing) {
      const current = String(existing.command);
      if (transparent.length && !current.endsWith(` ${transparent[0]}`)) {
        existing.command = `${current.replace(/ --(transparent|auto)$/, "")} ${transparent[0]}`;
        changes.push(`hooks.${spec.event}${spec.matcher ? ` (${spec.matcher})` : ""}: switched to ${transparent[0]!.slice(2)} mode`);
      }
      continue;
    }
    const command = [self.command, ...self.args, ...args].map(shellQuote).join(" ");
    list.push({ ...(spec.matcher ? { matcher: spec.matcher } : {}), hooks: [{ type: "command", command }] });
    changes.push(`added hooks.${spec.event}${spec.matcher ? ` (${spec.matcher})` : ""} → ${command}`);
  }
  return changes;
}

/**
 * Fail unless every path is inside `root` once symlinks are resolved: a missing path is fine, a
 * dangling link or one pointing out of the repo is not. Called before the first write, so a
 * rejected destination leaves every file untouched.
 */
export async function assertWithinRepo(root: string, paths: string[]): Promise<void> {
  const canonicalRoot = await realpath(root);
  for (const path of paths) {
    let info;
    try { info = await lstat(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    let target: string;
    try { target = await realpath(path); }
    catch (error) { if (info.isSymbolicLink()) throw new Error(`${path}: dangling symlink; left untouched`); throw error; }
    const rel = relative(canonicalRoot, target);
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error(`${path}: resolves outside the repo; left untouched`);
  }
}

export interface ClaudeInitResult {
  file: string;
  changes: string[];
}

/** Merge sgx into the repo's `.mcp.json` and `.claude/settings.json`; never overwrites, never leaves the repo. */
/** Where the sgx mod for Claude Code ships: `mod/` beside `src/` in a checkout or the npm package. */
export function modDir(): string | null {
  const dir = resolve(import.meta.dir, "../../mod");
  return existsSync(join(dir, ".claude-plugin", "plugin.json")) ? dir : null;
}

/**
 * After \`init --claude\`: the map, and the sgx mod that shows what Claude is doing on it
 * (docs/companion.md §8). The mod itself is installed by `init --global` (src/claude/global.ts), not per repository.
 */
export function modLines(root: string, claude: boolean): string[] {
  const mod = modDir();
  const seeded = (() => {
    const graph = openGraph(root);
    try {
      const store = openRepoMap(graph);
      loadMapFile(store, root);
      if (store.count() === 0) seedMap(store, graph);
      saveMapFile(store, root);
      return store.count();
    } finally {
      graph.close();
    }
  })();
  return [
    `map: ${seeded} nodes (sgx mindmap; \`sgx ui\` opens it at /map)`,
    ...(!claude ? [] : [mod ? `mod: \`sgx init --global\` installs the sgx mod for the live map (what Claude is doing, side questions, branches); /mindmap opens it. One session only: \`claude --plugin-dir ${mod}\`` : "mod: the sgx mod ships in sgx's checkout under mod/; `sgx init --global` from there installs it"]),
  ];
}

export async function initClaude(root: string, opts: { syncSources?: boolean; mode?: WiringMode; reset?: boolean } = {}): Promise<ClaudeInitResult[]> {
  const mode = opts.mode ?? "auto";
  const mcpPath = join(root, ".mcp.json");
  const settingsPath = join(root, ".claude", "settings.json");
  // Validate both destinations, including existing parents and dangling links, before any write.
  await assertWithinRepo(root, [mcpPath, dirname(settingsPath), settingsPath]);
  // Parse both before writing either, so a bad file aborts with nothing changed.
  const mcp = await readJson(mcpPath, ".mcp.json");
  const settings = await readJson(settingsPath, ".claude/settings.json");
  // `--reset`: sgx's own entries go first, so the merge below writes them fresh.
  const cleared = opts.reset ? { mcp: stripServer(mcp), settings: stripClaudeHooks(settings) } : { mcp: 0, settings: 0 };
  // Auto and transparent mode are hooks only: the agent is never sent an sgx tool (docs/transparent.md).
  // fx reads the same `.mcp.json` and has no hooks, so an entry it relies on stays.
  const fxWired = existsSync(join(root, "AGENTS.md")) && readFileSync(join(root, "AGENTS.md"), "utf8").includes(FX_START);
  // A reset that took an entry fx relies on puts it back: fx has no hooks to reach sgx otherwise.
  const mcpChanges = mode === "classic" || (fxWired && cleared.mcp) ? mergeMcp(mcp) : fxWired ? [] : dropMcp(mcp);
  const results = [
    { file: ".mcp.json", path: mcpPath, data: mcp, changes: [...resetLine(cleared.mcp), ...mcpChanges] },
    { file: ".claude/settings.json", path: settingsPath, data: settings, changes: [...resetLine(cleared.settings), ...mergeSettings(settings, selfCommand(), { ...opts, transparent: mode === "transparent", auto: mode === "auto", push: mode === "push" })] },
  ];
  for (const r of results) if (r.changes.length > 0) await writeJson(r.path, r.data);
  return results.map(({ file, changes }) => ({ file, changes }));
}

export const initCommand: Command = {
  summary: "create .sgx/, run the first index (--claude, --codex, --fx, --opencode, --global; --sync-sources adds source refresh; Claude Code is wired in push mode, --auto adds the guard, --classic the MCP tools; --reset rewrites sgx's entries fresh)",
  owner: "T7",
  async run(ctx) {
    const flags = parseFlags(ctx.args);
    const graph = openGraph(ctx.root);
    let indexed;
    try {
      indexed = await indexRepo(graph);
    } finally {
      graph.close();
    }
    let claude: ClaudeInitResult[] | undefined;
    let codex: CodexInitResult[] | undefined;
    let fx: FxInit | undefined;
    let opencode: OpencodeInitResult[] | undefined;
    let global: GlobalInitResult[] | undefined;
    try {
      const wiring = { syncSources: flags.bools.has("--sync-sources"), mode: modeOf(flags, ctx.root), reset: flags.bools.has("--reset") };
      // A mode chosen by flag is kept in sgx.json, so the next `sgx init --claude` repeats it.
      if (flagMode(flags) && flags.bools.has("--claude")) setWiring(ctx.root, wiring.mode);
      // `--global` writes the agent's own configuration instead of this repository's; the agent
      // flags then say which agents, and none of them means all four.
      if (flags.bools.has("--global")) {
        global = await initGlobal({
          ...wiring,
          claude: flags.bools.has("--claude"),
          codex: flags.bools.has("--codex"),
          fx: flags.bools.has("--fx"),
          opencode: flags.bools.has("--opencode"),
        });
      } else {
        if (flags.bools.has("--claude")) claude = await initClaude(ctx.root, wiring);
        if (flags.bools.has("--codex")) codex = await initCodex(ctx.root, wiring);
        if (flags.bools.has("--fx")) fx = await initFx(ctx.root, wiring);
        // opencode and fx have no auto mode yet: they stay classic unless `--transparent` asks.
        if (flags.bools.has("--opencode")) opencode = await initOpencode(ctx.root, { ...wiring, transparent: wiring.mode === "transparent" });
      }
    } catch (err) {
      console.error(`sgx init: ${err instanceof Error ? err.message : err}`);
      return 1;
    }
    if (ctx.json) {
      ctx.out(JSON.stringify({ root: ctx.root, index: indexed, ...(claude ? { claude } : {}), ...(codex ? { codex } : {}), ...(fx ? { fx } : {}), ...(opencode ? { opencode } : {}), ...(global ? { global } : {}) }));
      return 0;
    }
    const lines = [`initialised .sgx/ in ${ctx.root} · ${renderIndexResult(indexed)}`];
    for (const r of [...(claude ?? []), ...(codex ?? []), ...(fx?.files ?? []), ...(opencode ?? []), ...(global ?? [])]) {
      if (r.changes.length === 0) lines.push(`${r.file}: unchanged (sgx already configured)`);
      else for (const c of r.changes) lines.push(`${r.file}: ${c}`);
    }
    if (fx) lines.push(`note: ${fx.note}`);
    if (global) lines.push("note: global hooks carry --git-only — they stay silent outside a git repository");
    if (claude || codex || fx || opencode) lines.push(...modLines(ctx.root, Boolean(claude)));
    ctx.out(lines.join("\n"));
    return 0;
  },
};
