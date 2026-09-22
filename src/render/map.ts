import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getCsr, pageRank } from "../context/csr.ts";
import type { Graph } from "../db/graph.ts";
import { flavorText } from "../flavors/render.ts";
import { listFlavors } from "../flavors/store.ts";
import { l1Text } from "./symbols.ts";
import { estimateTokens, fmtInt, plural } from "./tokens.ts";

/** Packages named on the flavors line; the rest are counted, and `sgx flavors` lists them all. */
const FLAVOR_PACKAGES = 4;
export const DEFAULT_MAP_BUDGET = 1500;
const HEADER_RESERVE = 80;

export interface MapSymbol {
  handle: string;
  path: string;
  line: number;
  score: number;
}

export interface RepoMap {
  text: string;
  /** Estimated tokens of `text`; never above `budget`. */
  tokens: number;
  budget: number;
  epoch: number;
  entries: string[];
  symbols: MapSymbol[];
}

/** `bin` and `main` of the root package.json, as repo-relative paths that exist in the index. */
function packageEntries(graph: Graph, known: Set<string>): string[] {
  const file = join(graph.root, "package.json");
  if (!existsSync(file)) return [];
  let pkg: { bin?: unknown; main?: unknown };
  try {
    pkg = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const raw = typeof pkg.bin === "string" ? [pkg.bin] : pkg.bin && typeof pkg.bin === "object" ? Object.values(pkg.bin) : [];
  if (typeof pkg.main === "string") raw.push(pkg.main);
  return raw.filter((p): p is string => typeof p === "string").map((p) => p.replace(/^\.\//, "")).filter((p) => known.has(p));
}

interface Row {
  id: number;
  handle: string;
  kind: string;
  name: string;
  qualname: string;
  signature: string;
  path: string;
  line: number;
}

/**
 * Repo map (docs/spec.md §4): entry points, then the top directories with their most central exported
 * symbols at L1, ranked by global PageRank and packed into `budget` estimated tokens. Built for
 * SessionStart injection; deterministic for a given epoch.
 */
export function repoMap(graph: Graph, opts: { budget?: number } = {}): RepoMap {
  const budget = Math.max(1, Math.floor(opts.budget ?? DEFAULT_MAP_BUDGET));
  const limit = budget * 4;
  const epoch = graph.epoch();
  const csr = getCsr(graph);
  const rank = pageRank(csr);

  const files = graph.stmt<{ path: string; entry: number; is_test: number }, []>("SELECT path, entry, is_test FROM files ORDER BY path").all();
  const known = new Set(files.map((f) => f.path));
  const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "./");
  const dirFiles = new Map<string, number>();
  for (const f of files) if (!f.is_test) dirFiles.set(dirOf(f.path), (dirFiles.get(dirOf(f.path)) ?? 0) + 1);
  const entries = [...new Set([...packageEntries(graph, known), ...files.filter((f) => f.entry === 1 && !f.is_test).map((f) => f.path)])].sort();

  // A monorepo with sixty packages has sixty flavor lines; on payload they ate the whole budget and
  // the map showed no symbol at all. The root and the first few packages are named, the rest counted.
  const flavorPackages = listFlavors(graph).packages.filter((pkg) => pkg.flavors.length > 0);
  const shownFlavors = flavorPackages.slice(0, FLAVOR_PACKAGES);
  const flavorLine = flavorPackages.length > 0
    ? `flavors: ${shownFlavors.map((pkg) => `${pkg.root === "." ? "" : `${pkg.root} · `}${pkg.flavors.map(flavorText).join(" · ")}`).join(" | ")}${flavorPackages.length > shownFlavors.length ? ` | … ${flavorPackages.length - shownFlavors.length} more packages (sgx flavors)` : ""}`
    : "";
  const frameworkRows = graph
    .stmt<{ kind: string; count: number }, []>("SELECT kind, count(*) AS count FROM symbols WHERE kind IN ('route', 'page', 'layout', 'middleware', 'proxy', 'operation') GROUP BY kind")
    .all();
  const frameworkCounts = new Map(frameworkRows.map((row) => [row.kind, row.count]));
  const frameworkLabels: [string, string][] = [
    ["route", "routes"],
    ["page", "pages"],
    ["layout", "layouts"],
    ["middleware", "middleware"],
    ["proxy", "proxies"],
    ["operation", "operations"],
  ];
  const frameworkParts = frameworkLabels.flatMap(([kind, label]) => {
    const count = frameworkCounts.get(kind) ?? 0;
    return count > 0 ? [`${label} ${count}`] : [];
  });
  const frameworkLine = frameworkParts.length > 0 ? `framework: ${frameworkParts.join(" · ")}` : "";

  const rows = graph
    .stmt<Row, []>(
      `SELECT s.id, s.handle, s.kind, s.name, s.qualname, s.signature, f.path, s.start_line AS line
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.exported = 1 AND s.kind NOT IN ('module', 'method', 'section', 'key', 'selector', 'property', 'element') AND f.is_test = 0`,
    )
    .all();
  const scored = rows
    .map((r) => ({ r, score: csr.index[r.id]! >= 0 ? rank[csr.index[r.id]!]! : 0 }))
    .sort((a, b) => b.score - a.score || (a.r.path < b.r.path ? -1 : a.r.path > b.r.path ? 1 : 0) || a.r.line - b.r.line);
  const top = scored.length > 0 ? scored[0]!.score || 1 : 1;

  const base = (name: string) => name.slice(name.lastIndexOf("/") + 1);
  const line = (r: Row) => `  ${r.handle} ${l1Text(r.kind, r.qualname, r.signature, r.name)}  ${base(r.path)}:${r.line}`;
  const heading = (dir: string) => `${dir} (${plural(dirFiles.get(dir) ?? 0, "file")})`;

  let avail = limit - HEADER_RESERVE;
  const entryLine = entries.length > 0 ? `entry: ${entries.join(" · ")}` : "";
  const summaryLines = [flavorLine, frameworkLine, entryLine].filter(Boolean);
  const shownSummary: string[] = [];
  for (const summary of summaryLines) {
    if (summary.length + 2 > avail) continue;
    avail -= summary.length + 2;
    shownSummary.push(summary);
  }
  const chosen = new Map<string, typeof scored>();
  for (const s of scored) {
    if (s.score <= 0) continue;
    const dir = dirOf(s.r.path);
    const cost = line(s.r).length + 1 + (chosen.has(dir) ? 0 : heading(dir).length + 3);
    if (cost > avail) continue;
    avail -= cost;
    const list = chosen.get(dir);
    if (list) list.push(s);
    else chosen.set(dir, [s]);
  }

  const sections = [...chosen.keys()].sort().map((dir) => {
    const list = chosen.get(dir)!.sort((a, b) => (a.r.path < b.r.path ? -1 : a.r.path > b.r.path ? 1 : 0) || a.r.line - b.r.line);
    return [heading(dir), ...list.map((s) => line(s.r))].join("\n");
  });
  const symbols = [...chosen.values()].flat();
  const body = [...shownSummary, ...sections].join("\n\n");
  const head = (tokens: number) => `repo map · ~${fmtInt(tokens)}/${fmtInt(budget)} tok · ${plural(files.length, "file")} · ${plural(symbols.length, "symbol")} · epoch ${epoch}`;
  let text = `${head(0)}\n\n${body}`;
  for (let i = 0; i < 3; i++) text = `${head(estimateTokens(text))}\n\n${body}`;
  if (text.length > limit) text = text.slice(0, limit);
  return {
    text,
    tokens: estimateTokens(text),
    budget,
    epoch,
    entries,
    symbols: symbols
      .map((s) => ({ handle: s.r.handle, path: s.r.path, line: s.r.line, score: Math.round((s.score / top) * 100) / 100 }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.line - b.line),
  };
}
