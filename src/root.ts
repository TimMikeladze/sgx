import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Nearest ancestor of `from` containing `.git`, else `from` itself. */
export function findRoot(from: string = process.cwd()): string {
  const start = resolve(from);
  let dir = start;
  for (;;) {
    if (existsSync(resolve(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}
