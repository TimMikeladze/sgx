/**
 * Sibling repositories (docs/token-budget.md P7): a path outside this repository that belongs to
 * another one registered with `sgx repo add`, and indexed there, is answered from *that* graph —
 * by the guard and by `search`, `show` and `outline` — instead of being treated as "not ours".
 * An unregistered path, or a registered repository with no index yet, stays the shell's.
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DB_FILE, openGraph, SGX_DIR, type Graph } from "../db/graph.ts";
import { listRepos, openRegistryIfExists, type Registry } from "./registry.ts";

export interface Sibling {
  /** The sibling repository's root, symlinks resolved. */
  root: string;
  slug: string;
  /** The path relative to that root (`""` for the root itself). */
  rel: string;
}

/** Symlinks resolved, tolerating a path that does not exist (yet). */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
}

const inside = (root: string, abs: string): string | null => {
  const rel = relative(root, abs).replaceAll("\\", "/");
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel;
};

/**
 * The registered, indexed repository other than `root` that holds `abs`; the deepest one when
 * repositories nest. `reg` is passed by callers that ask many times (the guard).
 */
export function siblingOf(root: string, abs: string, reg: Registry | null = null): Sibling | null {
  const own = reg === null;
  const registry = reg ?? openRegistryIfExists();
  if (!registry) return null;
  try {
    const target = real(abs);
    const self = real(root);
    if (inside(self, target) !== null) return null;
    let best: Sibling | null = null;
    for (const r of listRepos(registry)) {
      if (!r.present) continue;
      const repoRoot = real(r.root);
      if (repoRoot === self) continue;
      const rel = inside(repoRoot, target);
      if (rel === null || (best && best.root.length >= repoRoot.length)) continue;
      if (!existsSync(join(repoRoot, SGX_DIR, DB_FILE))) continue;
      best = { root: repoRoot, slug: r.slug, rel };
    }
    return best;
  } finally {
    if (own) registry.close();
  }
}

/** Paths split into this repository's and each sibling's; `outside` is what neither indexes. */
export interface Partition {
  local: string[];
  siblings: { sibling: Sibling; rels: string[]; inputs: string[] }[];
  outside: string[];
}

/** Sort `paths` (as an agent wrote them, relative to `cwd`) by the repository that holds each. */
export function partition(root: string, paths: string[], cwd = root): Partition {
  const out: Partition = { local: [], siblings: [], outside: [] };
  const self = real(root);
  let reg: Registry | null | undefined;
  try {
    for (const p of paths) {
      const abs = resolve(cwd, p);
      if (!isAbsolute(p) && !p.startsWith("..")) {
        out.local.push(p);
        continue;
      }
      const rel = inside(self, real(abs));
      if (rel !== null) {
        out.local.push(rel || ".");
        continue;
      }
      reg ??= openRegistryIfExists();
      const sib = reg ? siblingOf(root, abs, reg) : null;
      if (!sib) {
        out.outside.push(p);
        continue;
      }
      const group = out.siblings.find((g) => g.sibling.root === sib.root);
      if (group) {
        group.rels.push(sib.rel || ".");
        group.inputs.push(p);
      } else out.siblings.push({ sibling: sib, rels: [sib.rel || "."], inputs: [p] });
    }
  } finally {
    reg?.close();
  }
  return out;
}

/** Run `fn` on a sibling's graph, read as last indexed, and close it. */
export function withSiblingGraph<T>(sibling: Sibling, fn: (graph: Graph) => T): T {
  const graph = openGraph(sibling.root);
  try {
    return fn(graph);
  } finally {
    graph.close();
  }
}

/** Every registered, indexed repository other than `root`: where an unknown handle may live. */
export function siblings(root: string): Sibling[] {
  const reg = openRegistryIfExists();
  if (!reg) return [];
  try {
    const self = real(root);
    return listRepos(reg)
      .filter((r) => r.present && real(r.root) !== self && existsSync(join(r.root, SGX_DIR, DB_FILE)))
      .map((r) => ({ root: real(r.root), slug: r.slug, rel: "" }));
  } finally {
    reg.close();
  }
}

/** The header a sibling's answer carries, so the agent knows which repository spoke. */
export const siblingHeader = (s: Sibling): string => `repo ${s.slug} · ${s.root}`;
