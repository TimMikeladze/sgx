/** Investigate a feature from its entry points, shared dependencies and tests. */
import type { Graph } from "../db/graph.ts";
import { queryTerms } from "../search/terms.ts";
import { find, type FindOptions } from "./find.ts";
import { notesFor } from "./notes.ts";
import { checkBudget, readBatch, renderBatch, type Batch } from "./read.ts";
import { stem } from "./text.ts";

interface FileRow {
  id: number;
  path: string;
  test: number;
}
interface Candidate extends FileRow {
  score: number;
  reason: string;
  focus?: number;
  usage?: number;
  names: Map<string, number>;
}
interface Entry {
  path: string;
  reason: string;
  selector: string;
  notes: string[];
}
export interface Feature {
  query: string;
  files: Entry[];
  source: Batch;
  truncated: boolean;
}

const generic = new Set("add update remove build create change edit fix explain feature explore page route app src lib test tests code data component components api index tsx jsx".split(" "));
const FILE = "SELECT id,path,is_test AS test FROM files WHERE source_id IS NULL";
const order = (a: Candidate, b: Candidate) => b.score - a.score || a.path.localeCompare(b.path);

/** Path names anchor a feature even when the query also contains generic words such as "page". */
function pathSeeds(graph: Graph, query: string): FileRow[] {
  const all = queryTerms(query);
  const terms = all.filter(t => !generic.has(t));
  if (!terms.length) return [];
  const rows = graph.stmt<FileRow>(FILE + " AND lower(path) LIKE ? ORDER BY length(path),path LIMIT 150");
  const files = new Map<number, FileRow>();
  for (const term of terms.slice(0, 8)) {
    for (const f of rows.all("%" + term + "%")) files.set(f.id, f);
  }
  const score = (f: FileRow) => {
    const tokens = queryTerms(f.path, 64);
    return terms.some(t => tokens.includes(t)) ? all.filter(t => tokens.includes(t)).length : 0;
  };
  // One path word out of a long query (`Markdown` in "sgx note writing Markdown filenames from title")
  // names a file by chance; a short query (`markdown extractor`) means it.
  const least = terms.length >= 4 ? 2 : 1;
  return [...files.values()].map(f => ({ f, score: score(f) })).filter(x => x.score >= least)
    .sort((a,b) => b.score - a.score || a.f.test - b.f.test || a.f.path.length - b.f.path.length).slice(0, 24).map(x => x.f);
}

async function candidates(graph: Graph, query: string, opts: FindOptions): Promise<Candidate[]> {
  const found = await find(graph, query, { ...opts, limit: 18 });
  const paths = pathSeeds(graph, query);
  const pool = new Map<number, Candidate>();
  const add = (f: FileRow, score: number, reason: string) => {
    let c = pool.get(f.id);
    if (!c) {
      c = { ...f, score, reason, names: new Map() };
      pool.set(f.id, c);
    } else if (score > c.score) {
      c.score = score;
      c.reason = reason;
    }
    return c;
  };
  const exact = graph.stmt<FileRow>(FILE + " AND path=?").get(query.replace(/^\.\//, "").split("#")[0]!);
  if (exact) add(exact, 200, "requested");
  for (const [i, f] of paths.entries()) {
    if (!f.test && /\.(mdx?|txt|json|ya?ml)$/i.test(f.path)) continue;
    const entry = queryTerms(f.path, 64).includes("page") && queryTerms(query).includes("page");
    add(f, (entry ? 140 : 80) - 2 * i, "path match");
  }
  for (const [i, hit] of found.hits.entries()) {
    const f = graph.stmt<FileRow>(FILE + " AND path=?").get(hit.path);
    if (!f) continue;
    const named = hit.via.includes("name") || query === hit.key || query === hit.path + "#" + hit.qualname;
    const c = add(f, named ? 110 : 40 - i, named ? "symbol match" : "search match");
    if (c.focus == null) {
      c.focus = hit.match?.line ?? hit.focus?.line ?? hit.line;
      if (named) c.names.set(hit.qualname, 100);
    }
  }
  const ranked = [...pool.values()].filter(f => !f.test).sort(order);
  const seeds = (ranked.some(f => f.score >= 60) ? ranked.filter(f => f.score >= 60) : ranked.slice(0, 3)).slice(0, 6);
  const imports = graph.stmt<FileRow>(`SELECT DISTINCT f.id,f.path,f.is_test AS test FROM imports i JOIN files f ON f.id=i.target_file_id
    WHERE i.file_id=? AND f.source_id IS NULL ORDER BY f.path LIMIT 60`);
  const uses = graph.stmt<FileRow & { symbol: string; n: number }>(`SELECT f.id,f.path,f.is_test AS test,d.qualname AS symbol,count(*) AS n
    FROM symbols s JOIN edges e ON e.src=s.id JOIN symbols d ON d.id=e.dst JOIN files f ON f.id=d.file_id
    WHERE s.file_id=? AND f.id!=s.file_id AND f.source_id IS NULL AND e.confidence>=0.9 AND d.kind!='module'
    GROUP BY d.id ORDER BY n DESC,d.id LIMIT 100`);
  const incoming = graph.stmt<FileRow>(`SELECT DISTINCT f.id,f.path,f.is_test AS test FROM imports i JOIN files f ON f.id=i.file_id
    WHERE i.target_file_id=? AND f.source_id IS NULL ORDER BY test DESC,f.path LIMIT 24`);
  const useLine = graph.stmt<{ line: number | null }>(`SELECT min(e.line) AS line FROM symbols s JOIN edges e ON e.src=s.id
    JOIN symbols d ON d.id=e.dst WHERE s.file_id=? AND d.file_id=? AND e.line>0
    AND e.kind IN ('calls','references') AND e.confidence>=0.9`);
  const reach = new Map<number, number>();
  for (const seed of seeds) {
    const seen = new Set<number>();
    const dependency = (f: FileRow) => {
      if (!seen.has(f.id)) {
        reach.set(f.id, (reach.get(f.id) ?? 0) + 1);
        seen.add(f.id);
      }
      return add(f, 18, "used by " + seed.path);
    };
    for (const f of imports.all(seed.id)) dependency(f);
    for (const f of uses.all(seed.id)) {
      const c = dependency(f);
      c.names.set(f.symbol, (c.names.get(f.symbol) ?? 0) + f.n);
    }
    for (const f of incoming.all(seed.id)) {
      const c = add(f, f.test ? 74 : 14, (f.test ? "test imports " : "imports ") + seed.path);
      if (f.test && !c.usage) c.usage = useLine.get(f.id, seed.id)?.line ?? undefined;
    }
  }
  for (const c of pool.values()) {
    const n = reach.get(c.id) ?? 0;
    if (n >= 2 && c.score < 60) c.reason = `shared by ${n} matches`;
    c.score += Math.min(50, 14 * n) + Math.min(c.names.size, 6);
  }
  const sorted = [...pool.values()].sort(order);
  if (exact) sorted.sort((a,b) => Number(b.id === exact.id) - Number(a.id === exact.id));
  return [...sorted.filter(c => !c.test).slice(0, 8), ...sorted.filter(c => c.test).slice(0, 2)];
}

export const EXPLORE_BUDGET = 12000;
export async function explore(graph: Graph, query: string, opts: FindOptions & { budget?: number } = {}): Promise<Feature> {
  const budget = opts.budget ?? EXPLORE_BUDGET;
  checkBudget(budget);
  if (!query.trim()) throw new Error("explore needs a feature, path or question");
  const result: Feature = { query, files: [], source: { budget, readings: [], issues: [], pending: [], truncated: false }, truncated: false };
  const terms = new Set(queryTerms(query).map(stem));
  const definitions = graph.stmt<{ name: string; start: number; end: number; exported: number }>(
    `SELECT qualname AS name,start_line AS start,end_line AS end,exported FROM symbols WHERE file_id=?
     AND kind NOT IN ('module','route','key','element','property','selector') ORDER BY start_line LIMIT 800`);
  const ranges: string[] = [];
  for (const c of await candidates(graph, query.trim(), opts)) {
    const defs = definitions.all(c.id);
    const ranked = defs.map(d => {
      const hits = queryTerms(d.name).filter(t => terms.has(stem(t))).length;
      const refs = c.names.get(d.name) ?? 0;
      const focus = c.focus && c.focus >= d.start && c.focus <= d.end;
      const score = hits * 6 + Math.min(refs, 8) + (refs >= 100 || query === c.path + "#" + d.name ? 100 : 0)
        + (focus ? 4 : 0) + d.exported + Math.min(2, (d.end - d.start) / 6);
      return { d, score };
    }).sort((a,b) => b.score - a.score);
    const def = ranked[0]?.d;
    // Tests often call the subject inside anonymous callbacks that have no indexed symbol.
    let selector = def ? c.path + "#" + def.name : c.path;
    if (c.usage) selector = `${c.path}:${Math.max(1, c.usage - 4)}-${c.usage + 8}`;
    else if (def && defs.filter(d => d.name === def.name).length > 1) selector = `${c.path}:${def.start}-${def.end}`;
    else if (def && def.start === def.end && c.score < 180 && !c.names.has(def.name)) {
      selector = `${c.path}:${Math.max(1, def.start - 3)}-${def.start + 12}`;
    }
    const notes = notesFor(opts.notes ?? [], c.path).slice(0, 2).map(n => `${n.status} ${n.title.slice(0, 100)} (${n.file})`);
    result.files.push({ path: c.path, reason: c.reason, selector, notes });
    if (renderFeature(result).length > budget * 0.45) {
      result.files.pop();
      result.truncated = true;
      break;
    }
    ranges.push(selector);
  }
  const left = budget - renderFeature(result).length - 2;
  if (ranges.length && left >= 500) {
    result.source = readBatch(graph, ranges, left, false);
    result.truncated ||= result.source.truncated;
  } else if (ranges.length) result.truncated = true;
  return result;
}

export function renderFeature(result: Feature): string {
  if (!result.files.length) return result.truncated ? "Increase the exploration budget." : "No matching code in the local index.";
  return ["Feature files · pass paths or path#symbol to sgx read",
    ...result.files.flatMap(f => [f.selector + "  (" + f.reason + ")", ...f.notes.map(n => "  " + n)]),
    renderBatch(result.source)].filter(Boolean).join("\n");
}
