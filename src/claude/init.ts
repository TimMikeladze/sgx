import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Command } from "../cli.ts";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { parseFlags, renderIndexResult } from "../index/cli.ts";
import { initCodex, type CodexInitResult } from "./codex.ts";
import { initFx, type FxInit } from "./fx.ts";
import { initGlobal, type GlobalInitResult } from "./global.ts";
import { initOpencode, type OpencodeInitResult } from "./opencode.ts";

export type Json = Record<string, unknown>;

/** How to run this sgx again: the compiled binary itself, or bun plus this checkout's entry when run from source. */
export function selfCommand(): { command: string; args: string[] } {
  const exec = process.execPath;
  if (/^bun(\.exe)?$/i.test(basename(exec))) return { command: exec, args: [resolve(import.meta.dir, "../cli.ts")] };
  return { command: exec, args: [] };
}

const shellQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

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

interface HookSpec {
  event: string;
  matcher?: string;
  sub: string;
  /** Takes `--transparent` in transparent mode (docs/transparent.md). */
  modal?: boolean;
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

const HOOKS: HookSpec[] = [
  { event: "SessionStart", sub: "session-start", modal: true },
  { event: "PostToolUse", matcher: "Edit|Write|MultiEdit", sub: "post-edit" },
  // The routing rule, enforced: a grep over indexed code is redirected to sgx (docs/guard.md).
  { event: "PreToolUse", matcher: GUARD_MATCHER, sub: "pre-tool", modal: true },
  // Silent unless `sgx trace on`: then each sgx call is named in the UI with what it returned.
  { event: "PostToolUse", matcher: TRACE_MATCHER, sub: "post-tool", mcpOnly: true },
  { event: "SessionStart", sub: "source-sync", args: SYNC_ARGS, optional: true },
  // A prompt pasted from an earlier session is traced back to it (docs/recall.md).
  { event: "UserPromptSubmit", sub: "prompt" },
];

const commandsOf = (entry: unknown): string[] =>
  isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks.flatMap((h) => (isObject(h) && typeof h.command === "string" ? [h.command] : [])) : [];

/** Add the two hooks to `.claude/settings.json` data. A hook already running `sgx hook <sub>` is left alone. */
export function mergeSettings(config: Json, self = selfCommand(), opts: { syncSources?: boolean; gitOnly?: boolean; transparent?: boolean } = {}): string[] {
  const hooks = config.hooks ?? (config.hooks = {});
  if (!isObject(hooks)) throw new Error(".claude/settings.json: hooks is not an object; left untouched");
  const changes: string[] = [];
  for (const spec of HOOKS) {
    if (spec.optional && !opts.syncSources) continue;
    if (spec.mcpOnly && opts.transparent) continue;
    const list = hooks[spec.event] ?? (hooks[spec.event] = []);
    if (!Array.isArray(list)) throw new Error(`.claude/settings.json: hooks.${spec.event} is not an array; left untouched`);
    const transparent = opts.transparent && spec.modal ? ["--transparent"] : [];
    const args = spec.args ?? ["hook", spec.sub, ...(opts.gitOnly ? ["--git-only"] : []), ...transparent];
    const marker = spec.args ? "source sync --stale" : `hook ${spec.sub}`;
    const existing = list.flatMap((e) => (isObject(e) && Array.isArray(e.hooks) ? e.hooks : [])).find((h) => isObject(h) && typeof h.command === "string" && h.command.includes(marker) && /sgx|cli\.ts/.test(h.command)) as Json | undefined;
    // An sgx hook already there is kept, except that `--transparent` switches its mode in place.
    if (existing) {
      if (transparent.length && !String(existing.command).includes("--transparent")) {
        existing.command = `${existing.command} --transparent`;
        changes.push(`hooks.${spec.event}${spec.matcher ? ` (${spec.matcher})` : ""}: switched to transparent mode`);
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
export async function initClaude(root: string, opts: { syncSources?: boolean; transparent?: boolean } = {}): Promise<ClaudeInitResult[]> {
  const mcpPath = join(root, ".mcp.json");
  const settingsPath = join(root, ".claude", "settings.json");
  // Validate both destinations, including existing parents and dangling links, before any write.
  await assertWithinRepo(root, [mcpPath, dirname(settingsPath), settingsPath]);
  // Parse both before writing either, so a bad file aborts with nothing changed.
  const mcp = await readJson(mcpPath, ".mcp.json");
  const settings = await readJson(settingsPath, ".claude/settings.json");
  // Transparent mode is hooks only: the agent never sees an sgx tool (docs/transparent.md).
  const results = [
    ...(opts.transparent ? [] : [{ file: ".mcp.json", path: mcpPath, data: mcp, changes: mergeMcp(mcp) }]),
    { file: ".claude/settings.json", path: settingsPath, data: settings, changes: mergeSettings(settings, selfCommand(), opts) },
  ];
  for (const r of results) if (r.changes.length > 0) await writeJson(r.path, r.data);
  return results.map(({ file, changes }) => ({ file, changes }));
}

export const initCommand: Command = {
  summary: "create .sgx/, run the first index (--claude, --codex, --fx, --opencode, --global; --sync-sources adds source refresh; --transparent: hooks only, no MCP)",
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
      const wiring = { syncSources: flags.bools.has("--sync-sources"), transparent: flags.bools.has("--transparent") };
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
        if (flags.bools.has("--opencode")) opencode = await initOpencode(ctx.root, wiring);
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
    ctx.out(lines.join("\n"));
    return 0;
  },
};
