/**
 * Staleness (docs/companion.md §5): a node whose anchored symbol body changed since it was anchored
 * is `changed`; one whose symbol or file no longer exists is `dangling`. Deterministic, so `check` can
 * report it like an outdated document, and only flagged nodes are worth a model rewrite.
 */
import type { MapNode, MapStore } from "./map.ts";

export interface StaleAnchor {
  node: string;
  label: string;
  kind: "symbol" | "file" | "document";
  target: string;
  state: "changed" | "dangling";
}

export function staleAnchors(store: MapStore): StaleAnchor[] {
  const out: StaleAnchor[] = [];
  for (const n of store.all()) {
    for (const a of n.anchors) {
      if (a.kind === "symbol") {
        const now = store.resolver.bodyHash(a.target);
        if (now === null) out.push({ node: n.id, label: n.label, kind: "symbol", target: a.target, state: "dangling" });
        else if (a.bodyHash && now !== a.bodyHash) out.push({ node: n.id, label: n.label, kind: "symbol", target: a.target, state: "changed" });
      } else if (a.kind === "file" || a.kind === "document") {
        if (!store.resolver.pathExists(a.target)) out.push({ node: n.id, label: n.label, kind: a.kind, target: a.target, state: "dangling" });
      }
    }
  }
  return out;
}

/** Re-anchor a node to its symbols' current bodies once its note has been reviewed. */
export function refreshAnchors(store: MapStore, node: MapNode): number {
  let n = 0;
  for (const a of node.anchors) {
    if (a.kind !== "symbol") continue;
    const now = store.resolver.bodyHash(a.target);
    if (now !== null && now !== a.bodyHash) {
      store.db.query("UPDATE map_anchors SET body_hash = ? WHERE scope = ? AND node = ? AND kind = 'symbol' AND target = ?").run(now, store.scope, node.id, a.target);
      n++;
    }
  }
  return n;
}
