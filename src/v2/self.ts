/** How sgx refers to itself in hooks and MCP entries, and the guard that keeps `init` inside the repo. */
import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";

/** The command that runs this sgx: the compiled binary, or bun with this checkout's cli.ts. */
export function selfCommand(): { command: string; args: string[] } {
  const exec = process.execPath;
  if (/^bun(\.exe)?$/i.test(basename(exec))) return { command: exec, args: [resolve(import.meta.dir, "../cli.ts")] };
  return { command: exec, args: [] };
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
