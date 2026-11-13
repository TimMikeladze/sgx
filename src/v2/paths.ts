/** Path arguments on the command line: repository-relative, and never outside the repository. */
import { realpathSync } from "node:fs";
import { isAbsolute, join, normalize, relative } from "node:path";

const escapes = (rel: string): boolean => rel === ".." || rel.startsWith("../") || isAbsolute(rel);

/**
 * The repository-relative form of a path argument ("" for the root), or null when it points
 * outside the repository: a `..` that climbs out, an absolute path elsewhere, or a link inside the
 * repository whose target is elsewhere.
 */
export function repoPath(root: string, raw: string): string | null {
  let rel = (isAbsolute(raw) ? relative(root, raw) : normalize(raw)).replaceAll("\\", "/");
  if (escapes(rel) && isAbsolute(raw)) {
    // /tmp and /private/tmp on macOS: the same directory under two names.
    try {
      rel = relative(realpathSync(root), realpathSync(raw)).replaceAll("\\", "/");
    } catch {
      return null;
    }
  }
  if (escapes(rel)) return null;
  rel = rel === "." ? "" : rel.replace(/^\.\//, "").replace(/\/+$/, "");
  try {
    const target = relative(realpathSync(root), realpathSync(join(root, rel)));
    if (escapes(target.replaceAll("\\", "/"))) return null;
  } catch {
    // a missing path is fine; it simply has nothing in the index
  }
  return rel;
}

/** One word that reads as a path (`src/x.ts`, `README.md`, `./lib`) rather than a task in prose. */
export const looksLikePath = (arg: string): boolean => !/\s/.test(arg) && (arg.includes("/") || /^\.\.?$/.test(arg) || /\.[A-Za-z0-9_-]+$/.test(arg));
