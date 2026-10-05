/**
 * Anchor resolvers (docs/companion.md §5). A repository map anchors to handles in its own graph. A
 * project or workspace map anchors across member repositories: symbol targets are `<repo>:@handle`,
 * paths are `<repo>:<path>`, and an agent names them the same way (`api:login`, `web:src/app.tsx`).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { lookupSymbol } from "../index/handles.ts";
import type { AnchorResolver } from "./map.ts";

/** Resolver over one repository's graph. */
export function graphResolver(graph: Graph): AnchorResolver {
  return {
    symbol(ref) {
      const r = lookupSymbol(graph, ref);
      if ("none" in r) return { none: true };
      if ("candidates" in r) return { candidates: r.candidates.map((c) => `${c.handle} ${c.qualname} ${c.path}:${c.start_line}`) };
      return { target: r.symbol.handle, bodyHash: r.symbol.body_hash };
    },
    bodyHash(target) {
      return graph.stmt<{ body_hash: string }, [string]>("SELECT body_hash FROM symbols WHERE handle = ?").get(target)?.body_hash ?? null;
    },
    pathExists(path) {
      return graph.stmt<{ id: number }, [string]>("SELECT id FROM files WHERE path = ?").get(path) !== null || existsSync(join(graph.root, path));
    },
  };
}

/** Split `<repo>:<rest>`; a bare ref with one member repository goes to that repository. */
function splitRepo(ref: string, members: string[]): { repo: string; rest: string } | null {
  const i = ref.indexOf(":");
  if (i > 0 && members.includes(ref.slice(0, i))) return { repo: ref.slice(0, i), rest: ref.slice(i + 1) };
  return members.length === 1 ? { repo: members[0]!, rest: ref } : null;
}

/**
 * Resolver across member repositories. `open` returns the graph for a member slug (callers cache and
 * close them); a member that cannot be opened resolves nothing.
 */
export function federatedResolver(members: string[], open: (slug: string) => Graph | null): AnchorResolver {
  const inRepo = (ref: string) => {
    const s = splitRepo(ref, members);
    if (!s) return null;
    const g = open(s.repo);
    return g ? { ...s, graph: g } : null;
  };
  return {
    symbol(ref) {
      const at = inRepo(ref);
      if (!at) return members.length > 1 ? { candidates: members.map((m) => `${m}:${ref}`) } : { none: true };
      const r = graphResolver(at.graph).symbol(at.rest);
      if ("target" in r) return { target: `${at.repo}:${r.target}`, bodyHash: r.bodyHash };
      if ("candidates" in r) return { candidates: r.candidates.map((c) => `${at.repo}:${c}`) };
      return r;
    },
    bodyHash(target) {
      const at = inRepo(target);
      return at ? graphResolver(at.graph).bodyHash(at.rest) : null;
    },
    pathExists(path) {
      const at = inRepo(path);
      return at ? graphResolver(at.graph).pathExists(at.rest) : false;
    },
  };
}
