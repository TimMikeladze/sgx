/**
 * Which map a command works on (docs/companion.md §16.1). One repository: its own `graph.db`, scope
 * `""`. A project: the registry, scope `project:<workspace>/<project>`. A workspace or `--all`: the
 * registry, scope `workspace:<workspace>`. Scoped maps anchor across member repositories.
 */
import { basename } from "node:path";
import type { Graph } from "../db/graph.ts";
import { openScope, resolveScope, type OpenScope, type ScopeSelector } from "../workspace/scope.ts";
import { slugify } from "../workspace/registry.ts";
import { federatedResolver, graphResolver } from "./anchors.ts";
import { MapStore } from "./map.ts";

/** A repository's own map. */
export function openRepoMap(graph: Graph): MapStore {
  return new MapStore(graph.db, "", graphResolver(graph), basename(graph.root));
}

/** The registry scope key for a selector, or `""` when the selector means one repository. */
export function scopeKey(workspace: string, sel: ScopeSelector): string {
  if (sel.project) return `project:${workspace}/${slugify(sel.project)}`;
  if (sel.workspace || sel.all) return `workspace:${workspace}`;
  return "";
}

/** A project or workspace map over an opened scope; members are its repositories' slugs. */
export function openScopedMap(scope: OpenScope, key: string): MapStore {
  const graphs = new Map(scope.repos.map((r) => [r.slug, r.graph] as const));
  const resolver = federatedResolver([...graphs.keys()], (slug) => graphs.get(slug) ?? null);
  return new MapStore(scope.registry.db, key, resolver, key.slice(key.indexOf(":") + 1));
}

export interface OpenedMap {
  store: MapStore;
  close(): void;
}

/** Resolve a selector and open its map; the caller closes it. */
export function openMap(root: string, sel: ScopeSelector = {}): OpenedMap {
  const scope = openScope(resolveScope(root, sel));
  const key = scopeKey(scope.workspace, sel);
  if (key === "" && scope.repos.length === 1) return { store: openRepoMap(scope.repos[0]!.graph), close: () => scope.close() };
  return { store: openScopedMap(scope, key || `workspace:${scope.workspace}`), close: () => scope.close() };
}
