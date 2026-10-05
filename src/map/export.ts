/**
 * Committed form of a map (`.sgx/map.json`, docs/companion.md §3): nodes and anchors, no events or
 * inbox. Keys are written in a fixed order so diffs stay readable. `importMap` also reads the old
 * mind-map-mod `.claude/codemap/map.json`, turning its `files` into file anchors where they exist.
 */
import type { Anchor, Flag, MapNode, MapStore, NodeKind, Option } from "./map.ts";

export const MAP_FORMAT = 1;

export interface ExportedNode {
  id: string;
  label: string;
  kind?: NodeKind;
  status?: string;
  note?: string;
  options?: Option[];
  chosen?: string;
  flags?: Flag[];
  anchors?: { kind: Anchor["kind"]; target: string }[];
  children?: ExportedNode[];
}

export interface ExportedMap {
  format: number;
  title: string;
  nodes: ExportedNode[];
}

function exportNode(n: MapNode): ExportedNode {
  return {
    id: n.id,
    label: n.label,
    ...(n.kind !== "topic" ? { kind: n.kind } : {}),
    ...(n.status ? { status: n.status } : {}),
    ...(n.note ? { note: n.note } : {}),
    ...(n.options.length ? { options: n.options } : {}),
    ...(n.chosen ? { chosen: n.chosen } : {}),
    ...(n.flags.length ? { flags: n.flags } : {}),
    ...(n.anchors.length ? { anchors: n.anchors.map((a) => ({ kind: a.kind, target: a.target })) } : {}),
    ...(n.children.length ? { children: n.children.map(exportNode) } : {}),
  };
}

export function exportMap(store: MapStore): ExportedMap {
  const tree = store.tree();
  return { format: MAP_FORMAT, title: tree.label, nodes: tree.children.map(exportNode) };
}

export const serializeMap = (m: ExportedMap): string => `${JSON.stringify(m, null, 2)}\n`;

/** mind-map-mod's shape: `{ root: { label, children: [{ label, files, kind, … }] }, nextId }`. */
interface LegacyNode {
  id?: string;
  label: string;
  kind?: NodeKind;
  status?: string;
  note?: string;
  options?: Option[];
  chosen?: string;
  suggested?: boolean;
  files?: string[];
  children?: LegacyNode[];
}

export interface ImportReport {
  nodes: number;
  /** Anchors that no longer resolve and were left off, as `label: target`. */
  skipped: string[];
}

function fromLegacy(n: LegacyNode): ExportedNode {
  return {
    id: n.id ?? "",
    label: n.label,
    ...(n.kind ? { kind: n.kind } : {}),
    ...(n.status ? { status: n.status } : {}),
    ...(n.note ? { note: n.note } : {}),
    ...(n.options ? { options: n.options } : {}),
    ...(n.chosen ? { chosen: n.chosen } : {}),
    ...(n.suggested ? { flags: ["suggested" as Flag] } : {}),
    ...(n.files?.length ? { anchors: n.files.map((f) => ({ kind: "file" as const, target: f })) } : {}),
    children: (n.children ?? []).map(fromLegacy),
  };
}

/** Parse either format. */
export function parseMap(json: string): ExportedMap {
  const data = JSON.parse(json) as Partial<ExportedMap> & { root?: LegacyNode };
  if (data.root) return { format: MAP_FORMAT, title: data.root.label, nodes: (data.root.children ?? []).map(fromLegacy) };
  if (data.format !== MAP_FORMAT || !Array.isArray(data.nodes)) throw new Error(`not a map file (expected format ${MAP_FORMAT})`);
  return data as ExportedMap;
}

/**
 * Replace the store's nodes with `map`. Anchors are re-resolved against the current code: a symbol
 * handle or path that no longer exists is reported, not fatal, so an old map still loads.
 */
export function importMap(store: MapStore, map: ExportedMap): ImportReport {
  const report: ImportReport = { nodes: 0, skipped: [] };
  const run = () => {
    store.clear({ by: "human" });
    const walk = (nodes: ExportedNode[], parent: string) => {
      for (const n of nodes) {
        const symbols: string[] = [];
        const files: string[] = [];
        const documents: string[] = [];
        const concepts: string[] = [];
        for (const a of n.anchors ?? []) {
          const ok = a.kind === "symbol" ? !("none" in store.resolver.symbol(a.target)) && !("candidates" in store.resolver.symbol(a.target)) : a.kind === "concept" || store.resolver.pathExists(a.target);
          if (!ok) report.skipped.push(`${n.label}: ${a.target}`);
          else ({ symbol: symbols, file: files, document: documents, concept: concepts })[a.kind].push(a.target);
        }
        const r = store.add(n.label.split(/\s+/).slice(0, 5).join(" "), parent, {
          kind: n.kind,
          status: n.status,
          note: n.note,
          options: n.options,
          chosen: n.chosen,
          flags: n.flags,
          symbols,
          files,
          documents,
          concepts,
        }, { by: "human" });
        if (!r.ok || !r.node) {
          report.skipped.push(`${n.label}: ${r.message}`);
          continue;
        }
        report.nodes++;
        walk(n.children ?? [], r.node.id);
      }
    };
    walk(map.nodes, "root");
  };
  if (store.db.inTransaction) run();
  else store.db.transaction(run)();
  return report;
}
