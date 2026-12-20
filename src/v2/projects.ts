/**
 * The repositories sgx has opened on this machine, for the web UI's project menu
 * (docs/v2/project-switcher.md). One JSON file outside any repository.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { gitSync } from "../git/git.ts";

export interface ProjectEntry {
  root: string;
  name: string;
  /** When sgx last opened it, ms. */
  opened: number;
}

/** `$SGX_CONFIG_DIR`, else `$XDG_CONFIG_HOME/sgx`, else `~/.config/sgx`. */
export function configDir(): string {
  if (process.env.SGX_CONFIG_DIR) return process.env.SGX_CONFIG_DIR;
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "sgx");
}

const file = (): string => join(configDir(), "projects.json");

/** A short, stable id for a repository root, used as `?p=` in the UI. */
export const projectId = (root: string): string => Bun.hash(root).toString(36).slice(0, 8);

const isDir = (p: string): boolean => existsSync(p) && statSync(p).isDirectory();

/** Every recorded repository that still exists, last opened first. */
export function readProjects(): ProjectEntry[] {
  let list: ProjectEntry[] = [];
  try {
    const raw = JSON.parse(readFileSync(file(), "utf8")) as unknown;
    if (Array.isArray(raw)) list = raw.filter((e): e is ProjectEntry => typeof e?.root === "string" && typeof e?.opened === "number");
  } catch {
    // No file yet, or one we can't read: an empty list either way.
  }
  return list.filter((e) => isDir(e.root)).map((e) => ({ ...e, name: e.name || basename(e.root) })).sort((a, b) => b.opened - a.opened);
}

const realOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** Under the system temp folders: agent sandboxes, test fixtures, `mktemp -d` clones. */
export function inTempDir(path: string): boolean {
  const roots = new Set(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", "/var/folders", "/private/var/folders"]);
  for (const t of [tmpdir(), process.env.TMPDIR]) if (t) roots.add(t.replace(/[\\/]+$/, "")).add(realOr(t).replace(/[\\/]+$/, ""));
  return [...roots].some((r) => path === r || path.startsWith(r + sep) || path.startsWith(`${r}/`));
}

/** A `git worktree add` checkout: its `.git` is a file pointing into the main repo's `.git/worktrees/`. */
export function linkedWorktree(root: string): boolean {
  try {
    const dotGit = join(root, ".git");
    if (statSync(dotGit).isDirectory()) return false;
    return /^gitdir:.*[\\/]worktrees[\\/]/m.test(readFileSync(dotGit, "utf8"));
  } catch {
    return false;
  }
}

/** Left out of the project menu unless it is the one being looked at: temp checkouts and linked worktrees. */
export const scratchCheckout = (root: string): boolean => inTempDir(root) || linkedWorktree(root);

/** Record that `root` was opened now. A failed write is ignored: the menu is a convenience. */
export function rememberProject(root: string, now = Date.now()): ProjectEntry {
  const entry = { root, name: basename(root), opened: now };
  try {
    const rest = readProjects().filter((e) => e.root !== root);
    mkdirSync(configDir(), { recursive: true });
    const tmp = `${file()}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify([entry, ...rest], null, 2)}\n`);
    renameSync(tmp, file());
  } catch {
    // Read-only home, full disk: the UI still works for the project it was started in.
  }
  return entry;
}

/** A path someone typed, as the root of its git repository: `~` expands, a subdirectory is fine. */
/** An absolute path to an existing directory, as an MCP client names its project. */
export function projectDir(path: string): string {
  if (!isAbsolute(path)) throw new Error(`${path} is not an absolute path`);
  const abs = resolve(path);
  if (!isDir(abs)) throw new Error(`${abs} is not a directory`);
  // The same checkout through a symlink is the same project: process.cwd() is already resolved.
  return realpathSync(abs);
}

export function projectRoot(path: string, cwd = process.cwd()): string {
  const raw = path.trim();
  if (!raw) throw new Error("no path given");
  const abs = resolve(cwd, raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
  if (!isDir(abs)) throw new Error(`${abs} is not a directory`);
  const top = gitSync(abs, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || !top.stdout.trim()) throw new Error(`${abs} is not in a git repository`);
  return top.stdout.trim();
}
