import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const SKIP = new Set(["node_modules", ".git", "dist", "build", "target", "vendor", ".sgx", ".next", "venv", ".venv"]);

/**
 * Git checkouts under `dir`, at most `depth` levels down. A directory that is itself a repository
 * is not descended into: nested checkouts are submodules, and submodules belong to their parent.
 */
export function scanRepos(dir: string, depth = 3): string[] {
  const roots: string[] = [];
  const walk = (current: string, left: number): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === ".git")) {
      roots.push(current);
      return;
    }
    if (left <= 0) return;
    for (const e of entries) {
      if (!e.isDirectory() || SKIP.has(e.name) || e.name.startsWith(".")) continue;
      walk(join(current, e.name), left - 1);
    }
  };
  walk(resolve(dir), Math.max(0, depth));
  return roots.sort();
}
