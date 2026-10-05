/**
 * A first map, so an agent edits one instead of inventing one (docs/companion.md §5). Modules from
 * the `/flow` architecture lens become topics anchored to their most-used exported symbols; documents
 * with front matter become topics anchored to themselves; decision records become decided nodes.
 */
import type { Graph } from "../db/graph.ts";
import { moduleOf } from "../ui/api.ts";
import { flowView } from "../ui/flow.ts";
import type { MapStore } from "./map.ts";

export interface SeedReport {
  topics: number;
  documents: number;
  decisions: number;
}

/** A module path as a label of at most five words: `src/ui/web` → `ui / web`. */
function moduleLabel(path: string): string {
  if (path === "." || path === "") return "top-level files";
  const parts = path.split("/").filter((p) => p && p !== "src" && p !== ".");
  return (parts.length ? parts : [path]).slice(-3).join(" / ").split(/\s+/).slice(0, 5).join(" ");
}

const words = (s: string, n = 5) => s.replace(/[^\p{L}\p{N}\s/&+-]/gu, " ").split(/\s+/).filter(Boolean).slice(0, n).join(" ");

/**
 * The most-used exported symbols of one module, by the architecture lens's own grouping rule
 * (`moduleOf`), so a parent topic like `src` does not take its submodules' symbols.
 */
function topSymbols(graph: Graph, module: string, limit = 3): string[] {
  return graph
    .stmt<{ handle: string; path: string }, []>(
      `SELECT s.handle, f.path FROM symbols s JOIN files f ON f.id = s.file_id
       LEFT JOIN edges e ON e.dst = s.id AND e.kind IN ('calls','references','imports')
       WHERE s.exported = 1 AND s.kind != 'module'
       GROUP BY s.id ORDER BY COUNT(e.src) DESC, s.name`,
    )
    .all()
    .filter((r) => moduleOf(r.path) === module)
    .slice(0, limit)
    .map((r) => r.handle);
}

/** Seed `store` from the graph. Existing nodes are kept: seeding only adds what is missing. */
export function seedMap(store: MapStore, graph: Graph, opts: { flow?: boolean; docs?: boolean } = {}): SeedReport {
  const report: SeedReport = { topics: 0, documents: 0, decisions: 0 };
  const actor = { by: "seed" as const };
  const run = () => {
    if (opts.flow !== false) {
      const modules = flowView(graph, { lens: "architecture" }).nodes.filter((n) => n.kind === "module" && (n.metrics.files ?? 0) > 0);
      // Too many modules for one level: group by their first directory.
      const group = modules.length > 8;
      for (const m of modules.sort((a, b) => (b.metrics.degree ?? 0) - (a.metrics.degree ?? 0)).slice(0, 40)) {
        const path = m.label;
        const top = path.split("/").filter((p) => p && p !== "src")[0] ?? path;
        let parent = "root";
        if (group && moduleLabel(path) !== top) {
          const g = store.add(words(top), "root", {}, actor);
          if (g.ok && g.node) parent = g.node.id;
        }
        const before = store.count();
        const parts = path.split("/").filter((p) => p && p !== "src");
        const label = parent === "root" ? moduleLabel(path) : parts.slice(1).slice(-3).join(" / ") || words(top);
        const r = store.add(label, parent, {
          note: `${m.metrics.files} file${m.metrics.files === 1 ? "" : "s"}${m.metrics.loc ? ` · ${m.metrics.loc} lines` : ""}`,
          symbols: topSymbols(graph, path),
        }, actor);
        if (r.ok && store.count() > before) report.topics++;
      }
    }
    if (opts.docs !== false) {
      const docs = graph
        .stmt<{ path: string; title: string; description: string; status: string }, []>(
          "SELECT f.path, d.title, d.description, d.status FROM doc_meta d JOIN files f ON f.id = d.file_id WHERE d.title != '' ORDER BY f.path",
        )
        .all();
      for (const d of docs) {
        const isDecision = /(^|\/)(adr|decisions)\//i.test(d.path);
        const parent = isDecision ? "Decisions" : "Docs";
        const p = store.add(parent, "root", {}, actor);
        if (!p.ok || !p.node) continue;
        const before = store.count();
        const r = store.add(words(d.title) || words(d.path), p.node.id, {
          ...(isDecision ? { kind: "decision" as const, options: [d.description || "as recorded"], chosen: d.description || "as recorded" } : {}),
          note: d.description,
          documents: [d.path],
        }, actor);
        if (r.ok && store.count() > before) isDecision ? report.decisions++ : report.documents++;
      }
    }
  };
  if (store.db.inTransaction) run();
  else store.db.transaction(run)();
  return report;
}
