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
  /** Exact checkout exceptions when a parent or the default enables a project. */
  disabledProjects: string[];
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
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { raw: {} };
    return { raw: {}, error: `Cannot read ${configFile()}` };
  }
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { raw: {}, error: `${configFile()} is not a JSON object` };
    return { raw: raw as Record<string, unknown> };
  } catch (e) {
    return { raw: {}, error: `${configFile()}: ${(e as Error).message}` };
  }
}

function scopeOf({ raw, error }: ReturnType<typeof readConfig>): EnabledList {
  const file = configFile();
  for (const key of ["enabled", "disabledProjects"]) {
    const paths = raw[key];
    if (paths !== undefined && (!Array.isArray(paths) || paths.some(p => typeof p !== "string" || !p.trim()))) {
      error = `"${key}" in ${file} must be an array of nonempty paths`;
    }
  }
  if (error) return { file, list: [], disabledProjects: [], error };
  return { file, list: (raw.enabled as string[] | undefined) ?? null, disabledProjects: (raw.disabledProjects as string[] | undefined) ?? [] };
}

export function readEnabled(): EnabledList {
  return scopeOf(readConfig());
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
export function enabledFor(root: string, scope = readEnabled()): boolean {
  const r = real(root);
  if (scope.error || scope.disabledProjects.some(p => real(expand(p)) === r)) return false;
  return scope.list === null || coveringEntry(r, scope.list) !== null;
}

/** Whether sgx runs for `root`, and the line of configuration that decides it. */
export function enabledReason(root: string, scope = readEnabled()): { on: boolean; why: string } {
  const r = real(root);
  if (scope.error) return { on: false, why: `${scope.error}; sgx runs nowhere until it is fixed` };
  if (scope.disabledProjects.some((p) => real(expand(p)) === r)) return { on: false, why: `switched off for this checkout (disabledProjects in ${scope.file})` };
  if (scope.list === null) return { on: true, why: `no enabled list in ${scope.file}, so sgx runs everywhere` };
  const entry = coveringEntry(r, scope.list);
  if (entry) return { on: true, why: real(expand(entry)) === r ? `on the enabled list in ${scope.file}` : `enabled through ${entry} in ${scope.file}` };
  return { on: false, why: scope.list.length ? `not on the enabled list in ${scope.file}` : `the enabled list in ${scope.file} is empty` };
}

/** Drop `enabled` and `disabledProjects` entries whose directory no longer exists; returns what went. */
export function pruneEnabled(): string[] {
  const config = readConfig();
  const scope = scopeOf(config);
  if (scope.error) throw new Error(scope.error);
  const gone = (p: string) => !existsSync(expand(p));
  const removed = [...(scope.list ?? []), ...scope.disabledProjects].filter(gone);
  if (!removed.length) return [];
  const { raw } = config;
  if (scope.list) raw.enabled = scope.list.filter((p) => !gone(p));
  const disabled = scope.disabledProjects.filter((p) => !gone(p));
  if (disabled.length) raw.disabledProjects = disabled;
  else delete raw.disabledProjects;
  writeConfig(raw);
  return removed;
}

function writeConfig(raw: Record<string, unknown>): void {
  mkdirSync(configDir(), { recursive: true });
  const tmp = `${configFile()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, configFile());
}

/** A path someone typed, as what the list stores: its git top level, else the directory itself. */
export function enabledTarget(path: string, cwd = process.cwd()): string {
  const abs = resolve(cwd, expand(path.trim() || "."));
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`${abs} is not a directory`);
  const top = gitSync(abs, ["rev-parse", "--show-toplevel"]);
  return real(top.code === 0 && top.stdout.trim() ? top.stdout.trim() : abs);
}

/** Toggle the effective state, preserving the rest of the machine's configuration. */
export function setEnabled(dir: string, action: boolean | "toggle") {
  const config = readConfig();
  const scope = scopeOf(config);
  if (scope.error) throw new Error(scope.error);
  const { raw } = config;
  const same = (p: string) => real(expand(p)) === dir;
  const on = action === "toggle" ? !enabledFor(dir, scope) : action;
  let list = scope.list;
  let disabled = scope.disabledProjects;
  const excepted = disabled.some(same);
  if (on) {
    if (excepted) disabled = disabled.filter(p => !same(p));
    // An explicit first enable starts an allowlist. Restoring an exception keeps the old default.
    if (list === null && !excepted) list = [dir];
    else if (list && !list.some(same) && (!excepted || !coveringEntry(dir, list))) list = [...list, dir];
  } else if (!excepted) {
    const remaining = list?.filter(p => !same(p)) ?? null;
    const parent = remaining && coveringEntry(dir, remaining);
    if (action === "toggle" && (!remaining || parent)) {
      disabled = [...disabled, dir];
    } else {
      if (!remaining) throw new Error(`sgx runs everywhere. Use sgx toggle to turn it off for this checkout.`);
      if (parent) throw new Error(`${dir} is enabled through ${parent}. Use sgx toggle to turn it off for this checkout.`);
      if (list?.length !== remaining.length) list = remaining;
    }
  }
  const changed = list !== scope.list || disabled !== scope.disabledProjects;
  if (changed) {
    if (list !== null) raw.enabled = list;
    if (disabled.length) raw.disabledProjects = disabled;
    else delete raw.disabledProjects;
    writeConfig(raw);
  }
  return { list, changed, on };
}
