/**
 * Library entrypoint (docs/companion.md §4). The Claude Code mod, the UI and tests import sgx from
 * here instead of shelling out to the CLI. Every function takes an opened graph; none reads globals.
 */
export { openGraph, type Graph } from "./db/graph.ts";
export { findRoot } from "./root.ts";
export { findSymbols, type FindHit } from "./index/search.ts";
export { lookupSymbol, type SymbolRow } from "./index/handles.ts";
export { impact, resolveTargets, testFilesFor, cochangeOf, type ImpactResult } from "./analysis/impact.ts";
export { check, type CheckResult, type Finding } from "./analysis/check.ts";
export { packContext, DEFAULT_BUDGET, type ContextResult } from "./context/pack.ts";
export { addNote, listNotes, type NoteRecord } from "./watch/notes.ts";

export {
  MapStore, flatten, KINDS, STATUSES, FLAGS,
  type MapNode, type NodeKind, type NodeFields, type Anchor, type AnchorInput, type MapEvent, type InboxItem, type Result as MapResult,
} from "./map/map.ts";
export { openRepoMap, openScopedMap, openMap, scopeKey } from "./map/scope.ts";
export { graphResolver, federatedResolver } from "./map/anchors.ts";
export { staleAnchors, refreshAnchors, type StaleAnchor } from "./map/stale.ts";
export { toAscii, toOutline, toMermaid, tagOf } from "./map/render.ts";
export { exportMap, importMap, parseMap, serializeMap, type ExportedMap } from "./map/export.ts";
