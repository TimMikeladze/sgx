/** How sgx refers to itself in hooks and MCP entries, and the guard that keeps `init` inside the repo. */
import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";

/** A cli.ts inside node_modules or Bun's install cache belongs to an installed package, not a checkout. */
export const isInstalled = (cli: string): boolean => /[\\/](node_modules|\.bun[\\/]install[\\/]cache)[\\/]/.test(cli);

/**
 * The command that runs this sgx, as `init` writes it into hooks and MCP entries. The compiled
 * binary is its own path; a checkout is bun with its cli.ts. An installed package is `sgx` when
 * that is on PATH, else `bunx sgx.sh`: a path into node_modules or bunx's cache would end up in a
 * committed settings file and break on the next machine or the next cache clean.
 */
export function selfCommand(which: (cmd: string) => string | null = (cmd) => Bun.which(cmd)): { command: string; args: string[] } {
  const exec = process.execPath;
  if (!/^bun(\.exe)?$/i.test(basename(exec))) return { command: exec, args: [] };
  const cli = resolve(import.meta.dir, "../cli.ts");
  if (!isInstalled(cli)) return { command: exec, args: [cli] };
  return which("sgx") ? { command: "sgx", args: [] } : { command: "bunx", args: ["sgx.sh"] };
}

export const shellQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/**
 * Fail unless every path is inside `root` once symlinks are resolved: a missing path is fine, a
 * dangling link or one pointing out of the repo is not. Called before the first write, so a
 * rejected destination leaves every file untouched.
 */
export async function assertWithinRepo(root: string, paths: string[]): Promise<void> {
  const canonicalRoot = await realpath(root);
  for (const path of paths) {
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let target: string;
    try {
      target = await realpath(path);
    } catch (error) {
      if (info.isSymbolicLink()) throw new Error(`${path}: dangling symlink; left untouched`);
      throw error;
    }
    const rel = relative(canonicalRoot, target);
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error(`${path}: resolves outside the repo; left untouched`);
  }
}
