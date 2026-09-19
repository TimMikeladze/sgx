import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gitListFiles } from "../git/git.ts";
import { compileMatchers, type CairnConfig } from "./config.ts";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".cairn", "vendor", "target"]);

/** Root `.gitignore` lines turned into matchers, for directories that are not git work trees. */
function gitignoreMatchers(root: string): ((path: string) => boolean)[] {
  const file = join(root, ".gitignore");
  if (!existsSync(file)) return [];
  const out: ((path: string) => boolean)[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    let p = line.trim();
    if (!p || p.startsWith("#") || p.startsWith("!")) continue;
    const dirOnly = p.endsWith("/");
    if (dirOnly) p = p.slice(0, -1);
    const anchored = p.includes("/");
    p = p.replace(/^\//, "");
    const g = new Bun.Glob(anchored ? p : `**/${p}`);
    out.push((path) => {
      const parts = path.split("/");
      // The pattern matches the path itself (files only when not dir-only) or an ancestor directory.
      const last = dirOnly ? parts.length - 1 : parts.length;
      for (let i = 1; i <= last; i++) if (g.match(parts.slice(0, i).join("/"))) return true;
      return false;
    });
  }
  return out;
}

function walk(root: string, dir: string, out: string[]): void {
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(root, rel, out);
    } else if (e.isFile()) out.push(rel);
  }
}

/**
 * The repo-relative file set (docs/spec.md §3): `git ls-files -co --exclude-standard` in a git
 * work tree, else a walk that skips node_modules, .git, dist, build, .cairn, vendor, target
 * and root `.gitignore` entries. `cairn.json` include/exclude apply on top. Sorted.
 */
export async function listFiles(root: string, cfg: CairnConfig): Promise<string[]> {
  let files: string[];
  if (existsSync(join(root, ".git"))) {
    files = (await gitListFiles(root)).filter((p) => !p.startsWith(".cairn/"));
  } else {
    files = [];
    walk(root, "", files);
    const ignored = gitignoreMatchers(root);
    if (ignored.length > 0) files = files.filter((p) => !ignored.some((m) => m(p)));
  }
  const m = compileMatchers(cfg);
  return files.filter((p) => m.included(p)).sort();
}
