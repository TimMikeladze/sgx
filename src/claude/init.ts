import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Command } from "../cli.ts";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { parseFlags, renderIndexResult } from "../index/cli.ts";
import { initCodex, type CodexInitResult } from "./codex.ts";

type Json = Record<string, unknown>;

/** How to run this sgx again: the compiled binary itself, or bun plus this checkout's entry when run from source. */
export function selfCommand(): { command: string; args: string[] } {
  const exec = process.execPath;
  if (/^bun(\.exe)?$/i.test(basename(exec))) return { command: exec, args: [resolve(import.meta.dir, "../cli.ts")] };
  return { command: exec, args: [] };
}

const shellQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parsed JSON object of an existing file, `{}` when absent; throws with the file named when it is not an object. */
async function readJson(path: string, label: string): Promise<Json> {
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

async function writeJson(path: string, value: Json): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Add the `sgx` server to `.mcp.json` data. Returns what changed; an existing `sgx` entry is kept as it is. */
export function mergeMcp(config: Json, self = selfCommand()): string[] {
  const servers = config.mcpServers ?? (config.mcpServers = {});
  if (!isObject(servers)) throw new Error(".mcp.json: mcpServers is not an object; left untouched");
  if ("sgx" in servers) return [];
  servers.sgx = { type: "stdio", command: self.command, args: [...self.args, "mcp"] };
  return [`added mcpServers.sgx → ${[self.command, ...self.args, "mcp"].map(shellQuote).join(" ")}`];
}

interface HookSpec {
  event: string;
  matcher?: string;
  sub: string;
}

const HOOKS: HookSpec[] = [
  { event: "SessionStart", sub: "session-start" },
  { event: "PostToolUse", matcher: "Edit|Write|MultiEdit", sub: "post-edit" },
];

const commandsOf = (entry: unknown): string[] =>
  isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks.flatMap((h) => (isObject(h) && typeof h.command === "string" ? [h.command] : [])) : [];

/** Add the two hooks to `.claude/settings.json` data. A hook already running `sgx hook <sub>` is left alone. */
export function mergeSettings(config: Json, self = selfCommand()): string[] {
  const hooks = config.hooks ?? (config.hooks = {});
  if (!isObject(hooks)) throw new Error(".claude/settings.json: hooks is not an object; left untouched");
  const changes: string[] = [];
  for (const spec of HOOKS) {
    const list = hooks[spec.event] ?? (hooks[spec.event] = []);
    if (!Array.isArray(list)) throw new Error(`.claude/settings.json: hooks.${spec.event} is not an array; left untouched`);
    if (list.some((e) => commandsOf(e).some((c) => new RegExp(`\\bhook ${spec.sub}\\b`).test(c) && /sgx|cli\.ts/.test(c)))) continue;
    const command = [self.command, ...self.args, "hook", spec.sub].map(shellQuote).join(" ");
    list.push({ ...(spec.matcher ? { matcher: spec.matcher } : {}), hooks: [{ type: "command", command }] });
    changes.push(`added hooks.${spec.event}${spec.matcher ? ` (${spec.matcher})` : ""} → ${command}`);
  }
  return changes;
}

export interface ClaudeInitResult {
  file: string;
  changes: string[];
}

/** Merge sgx into the repo's `.mcp.json` and `.claude/settings.json`; never overwrites, never leaves the repo. */
export async function initClaude(root: string): Promise<ClaudeInitResult[]> {
  const mcpPath = join(root, ".mcp.json");
  const settingsPath = join(root, ".claude", "settings.json");
  // Validate both destinations, including existing parents and dangling links, before any write.
  const canonicalRoot = await realpath(root);
  for (const path of [mcpPath, dirname(settingsPath), settingsPath]) {
    let info;
    try { info = await lstat(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    let target: string;
    try { target = await realpath(path); }
    catch (error) { if (info.isSymbolicLink()) throw new Error(`${path}: dangling symlink; left untouched`); throw error; }
    const rel = relative(canonicalRoot, target);
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error(`${path}: resolves outside the repo; left untouched`);
  }
  // Parse both before writing either, so a bad file aborts with nothing changed.
  const mcp = await readJson(mcpPath, ".mcp.json");
  const settings = await readJson(settingsPath, ".claude/settings.json");
  const results = [
    { file: ".mcp.json", path: mcpPath, data: mcp, changes: mergeMcp(mcp) },
    { file: ".claude/settings.json", path: settingsPath, data: settings, changes: mergeSettings(settings) },
  ];
  for (const r of results) if (r.changes.length > 0) await writeJson(r.path, r.data);
  return results.map(({ file, changes }) => ({ file, changes }));
}

export const initCommand: Command = {
  summary: "create .sgx/, run the first index (--claude, --codex wire the agent)",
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
    try {
      if (flags.bools.has("--claude")) claude = await initClaude(ctx.root);
      if (flags.bools.has("--codex")) codex = await initCodex(ctx.root);
    } catch (err) {
      console.error(`sgx init: ${err instanceof Error ? err.message : err}`);
      return 1;
    }
    if (ctx.json) {
      ctx.out(JSON.stringify({ root: ctx.root, index: indexed, ...(claude ? { claude } : {}), ...(codex ? { codex } : {}) }));
      return 0;
    }
    const lines = [`initialised .sgx/ in ${ctx.root} · ${renderIndexResult(indexed)}`];
    for (const r of [...(claude ?? []), ...(codex ?? [])]) {
      if (r.changes.length === 0) lines.push(`${r.file}: unchanged (sgx already configured)`);
      else for (const c of r.changes) lines.push(`${r.file}: ${c}`);
    }
    ctx.out(lines.join("\n"));
    return 0;
  },
};
