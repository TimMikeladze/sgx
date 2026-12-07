/**
 * Which repositories `sgx hook` and `sgx mcp` run in on this machine (docs/v2/enabled-projects.md):
 * `enabled` in `<configDir>/config.json`. No list means every repository.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { gitSync } from "../git/git.ts";
import { configDir } from "./projects.ts";

export const configFile = (): string => join(configDir(), "config.json");

export interface EnabledList {
  file: string;
  /** `null`: no list, sgx runs everywhere. */
  list: string[] | null;
  /** Why the file was unreadable; sgx then runs nowhere. */
  error?: string;
}

const expand = (p: string): string => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

/** Real path when it exists, so `/var` and `/private/var` compare equal on macOS. */
function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function readConfig(): { raw: Record<string, unknown>; error?: string } {
  let text: string;
  try {
    text = readFileSync(configFile(), "utf8");
  } catch {
    return { raw: {} };
  }
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { raw: {}, error: `${configFile()} is not a JSON object` };
    return { raw: raw as Record<string, unknown> };
  } catch (e) {
    return { raw: {}, error: `${configFile()}: ${(e as Error).message}` };
  }
}

export function readEnabled(): EnabledList {
  const file = configFile();
  const { raw, error } = readConfig();
  if (error) return { file, list: [], error };
  const v = raw.enabled;
  if (v === undefined) return { file, list: null };
  if (!Array.isArray(v) || v.some((e) => typeof e !== "string")) return { file, list: [], error: `"enabled" in ${file} must be an array of paths` };
  return { file, list: v as string[] };
}

/** The entry that covers `root`, or null. */
export function coveringEntry(root: string, list: string[]): string | null {
  const r = real(root);
  return list.find((entry) => {
    const e = real(expand(entry));
    return r === e || r.startsWith(e.endsWith(sep) ? e : e + sep);
  }) ?? null;
}

/** Whether sgx's hook and MCP server run for the repository at `root`. Never throws. */
export function enabledFor(root: string): boolean {
  const { list } = readEnabled();
  return list === null || coveringEntry(root, list) !== null;
}

/** A path someone typed, as what the list stores: its git top level, else the directory itself. */
export function enabledTarget(path: string, cwd = process.cwd()): string {
  const abs = resolve(cwd, expand(path.trim() || "."));
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`${abs} is not a directory`);
  const top = gitSync(abs, ["rev-parse", "--show-toplevel"]);
  return real(top.code === 0 && top.stdout.trim() ? top.stdout.trim() : abs);
}

/** Add or remove `dir` (a value from {@link enabledTarget}). Other keys in the file are kept. */
export function setEnabled(dir: string, on: boolean): { list: string[]; changed: boolean } {
  const { raw, error } = readConfig();
  if (error) throw new Error(`${error}; fix or delete it first`);
  if (raw.enabled !== undefined && (!Array.isArray(raw.enabled) || raw.enabled.some((e) => typeof e !== "string"))) {
    throw new Error(`"enabled" in ${configFile()} must be an array of paths; fix or delete it first`);
  }
  if (!on && raw.enabled === undefined) throw new Error(`there is no enabled list in ${configFile()}, so sgx runs in every repository; \`sgx enable <path>\` starts one`);
  const cur = (raw.enabled as string[] | undefined) ?? [];
  const same = (e: string): boolean => real(expand(e)) === dir;
  const next = on ? (cur.some(same) ? cur : [...cur, dir]) : cur.filter((e) => !same(e));
  const via = on ? null : coveringEntry(dir, next);
  if (via) throw new Error(`${dir} is enabled through ${via}; remove that entry to turn it off`);
  const changed = next.length !== cur.length || raw.enabled === undefined;
  if (changed) {
    mkdirSync(configDir(), { recursive: true });
    const tmp = `${configFile()}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ...raw, enabled: next }, null, 2)}\n`);
    renameSync(tmp, configFile());
  }
  return { list: next, changed };
}
