/**
 * `outline`, `search` and `show` across the repository boundary (docs/token-budget.md P7): the part
 * of a request that names a sibling repository is answered from that repository's graph, under a
 * `repo <slug>` header. Shared by the MCP tools and the CLI, so both reach the same repositories.
 */
import type { Graph } from "../db/graph.ts";
import { renderSearch, searchText, type SearchOptions } from "../index/grep.ts";
import { outlineAll } from "../render/outline.ts";
import { showSymbols, type ShowOptions, type ShownSymbol } from "../watch/show.ts";
import { partition, siblingHeader, siblings, withSiblingGraph } from "./sibling.ts";

/** Outlines of paths here and in sibling repositories. `missing` are the paths nothing indexes. */
export function outlineReach(graph: Graph, inputs: string[], cwd = graph.root): { text: string; missing: string[] } {
  const part = partition(graph.root, inputs, cwd);
  const here = part.local.length ? outlineAll(graph, part.local) : { text: "", missing: [] };
  const texts = here.text ? [here.text] : [];
  const missing = [...here.missing, ...part.outside];
  for (const g of part.siblings) {
    const r = withSiblingGraph(g.sibling, (sg) => outlineAll(sg, g.rels));
    if (r.text) texts.push(`${siblingHeader(g.sibling)}\n${r.text}`);
    missing.push(...r.missing.map((m) => g.inputs[g.rels.indexOf(m)] ?? m));
  }
  return { text: texts.join("\n\n"), missing };
}

/** Text search here and, for paths that belong to them, in sibling repositories. */
export function searchReach(graph: Graph, query: string, opts: SearchOptions = {}, cwd = graph.root): { text: string; error?: string; total: number } {
  const part = partition(graph.root, opts.paths ?? [], cwd);
  if (part.siblings.length === 0 && part.outside.length === 0) {
    const r = searchText(graph, query, opts);
    return { text: renderSearch(r), total: r.total, ...(r.error ? { error: r.error } : {}) };
  }
  const texts: string[] = [];
  let total = 0;
  if (part.local.length) {
    const r = searchText(graph, query, { ...opts, paths: part.local });
    if (r.error) return { text: renderSearch(r), error: r.error, total: 0 };
    texts.push(renderSearch(r));
    total += r.total;
  }
  for (const g of part.siblings) {
    const r = withSiblingGraph(g.sibling, (sg) => searchText(sg, query, { ...opts, paths: g.rels }));
    if (r.error) return { text: renderSearch(r), error: r.error, total: 0 };
    texts.push(`${siblingHeader(g.sibling)}\n${renderSearch(r)}`);
    total += r.total;
  }
  for (const p of part.outside) texts.push(`nothing indexed at '${p}' (outside this repository; \`sgx repo add <its root>\` indexes it here)`);
  return { text: texts.join("\n\n"), total };
}

/**
 * Symbols by reference here, then — for a reference that matched nothing — in the sibling that holds
 * its `path#name` path, or in any registered sibling for a bare handle. Sibling bodies skip this
 * session's ledger, which only knows this repository's handles.
 */
export function showReach(graph: Graph, refs: string[], opts: ShowOptions = {}, cwd = graph.root): { blocks: ShownSymbol[]; errors: string[] } {
  const here = showSymbols(graph, refs, opts);
  const unmatched = refs.filter((r) => here.errors.includes(`no symbol matches '${r}'`));
  if (unmatched.length === 0) return here;
  const { ledger: _ledger, fresh: _fresh, ...rest } = opts;
  const blocks = [...here.blocks];
  const errors = here.errors.filter((e) => !unmatched.some((r) => e === `no symbol matches '${r}'`));
  let others: ReturnType<typeof siblings> | undefined;
  for (const ref of unmatched) {
    const hash = ref.indexOf("#");
    let found = false;
    if (hash > 0) {
      const part = partition(graph.root, [ref.slice(0, hash)], cwd);
      const g = part.siblings[0];
      if (g) {
        const r = withSiblingGraph(g.sibling, (sg) => showSymbols(sg, [`${g.rels[0]}${ref.slice(hash)}`], rest));
        for (const b of r.blocks) blocks.push({ ...b, text: `${siblingHeader(g.sibling)}\n${b.text}` });
        found = r.blocks.length > 0;
      }
    } else if (ref.startsWith("@")) {
      others ??= siblings(graph.root);
      for (const s of others) {
        const r = withSiblingGraph(s, (sg) => showSymbols(sg, [ref], rest));
        if (r.blocks.length === 0) continue;
        for (const b of r.blocks) blocks.push({ ...b, text: `${siblingHeader(s)}\n${b.text}` });
        found = true;
        break;
      }
    }
    if (!found) errors.push(`no symbol matches '${ref}'`);
  }
  return { blocks, errors };
}
