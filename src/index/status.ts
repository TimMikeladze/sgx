/**
 * `status`: what the index is and how fresh it is (docs/routing.md §Four rules, rule 2).
 *
 * Two bash habits `improve` measured have no other answer. `ls -la ~/.sgx` asks when the index was
 * last built, because nothing reported it. A `wc -l` / `wc -c` loop over a list of files asks what
 * reading them would cost, and the index already holds every number in that loop — lines, bytes,
 * and the outline-versus-full token comparison that decides whether to read a file at all.
 */
import type { Graph } from "../db/graph.ts";
import { fmtInt, fmtTokens } from "../render/tokens.ts";
import { coverage } from "../semantic/store.ts";
import { graphStats } from "./stats.ts";

export interface FileMetric {
  path: string;
  lang: string;
  loc: number;
  bytes: number;
  symbols: number;
  /** Reading the file whole, at ~4 characters a token. */
  fullTokens: number;
}

const CHARS_PER_TOKEN = 4;

/** Lines, bytes, symbols and token cost for every indexed file under each of `paths`. */
export function fileMetrics(graph: Graph, paths: string[]): FileMetric[] {
  const out: FileMetric[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const path = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    const rows = graph
      .stmt<{ path: string; lang: string; loc: number; size: number; symbols: number }, [string, string]>(
        `SELECT f.path, f.lang, f.loc, f.size, (SELECT count(*) FROM symbols s WHERE s.file_id = f.id AND s.kind != 'module') AS symbols
         FROM files f WHERE f.path = ?1 OR substr(f.path, 1, length(?2)) = ?2 ORDER BY f.path`,
      )
      .all(path, path === "" || path === "." ? "" : `${path}/`);
    for (const r of rows) {
      if (seen.has(r.path)) continue;
      seen.add(r.path);
      out.push({ path: r.path, lang: r.lang || "other", loc: r.loc, bytes: r.size, symbols: r.symbols, fullTokens: Math.ceil(r.size / CHARS_PER_TOKEN) });
    }
  }
  return out;
}

/** `3 minutes ago`, `2 days ago`: how stale the index is, in the terms the question was asked in. */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/** The `status` tool's text. With `paths`, the per-file table replaces a `wc` loop. */
export function renderIndexStatus(graph: Graph, paths: string[] = [], now = Date.now()): string {
  const s = graphStats(graph);
  const c = coverage(graph);
  const built = s.lastIndex ? ` · built ${ago(s.lastIndex.ts, now)} in ${s.lastIndex.ms}ms` : " · never indexed (`sgx index`)";
  const semantic = c.eligible === 0
    ? "semantic  nothing eligible"
    : c.judged === 0
      ? `semantic  not built — \`where\` falls back to name search (${fmtInt(c.eligible)} symbols eligible, \`sgx enrich\`)`
      : `semantic  ${fmtInt(c.judged)} of ${fmtInt(c.eligible)} judged${c.stale > 0 ? ` · ${fmtInt(c.stale)} stale (\`sgx enrich\`)` : ""} · ${fmtInt(c.concepts)} concepts${c.model ? ` · ${c.model}` : ""}`;
  const lines = [
    `epoch ${s.epoch}${built}`,
    `index     ${fmtInt(s.files)} files · ${fmtInt(s.loc)} lines · ${fmtInt(s.symbols)} symbols · ${fmtInt(s.edges)} edges`,
    `languages ${s.languages.slice(0, 8).map((l) => `${l.lang} ${l.files}`).join(" · ") || "none"}`,
    semantic,
    `git       ${s.git.head ? `HEAD ${s.git.head.slice(0, 7)} · ${fmtInt(s.git.churnFiles)} files with history` : "no history mined"}`,
  ];
  if (paths.length === 0) return lines.join("\n");

  const rows = fileMetrics(graph, paths);
  if (rows.length === 0) return [...lines, "", `nothing indexed at ${paths.map((p) => `'${p}'`).join(", ")}`].join("\n");
  const width = Math.max(...rows.map((r) => r.path.length));
  const totalLoc = rows.reduce((n, r) => n + r.loc, 0);
  const totalTok = rows.reduce((n, r) => n + r.fullTokens, 0);
  return [
    ...lines,
    "",
    `${fmtInt(rows.length)} file${rows.length === 1 ? "" : "s"} · ${fmtInt(totalLoc)} lines · reading them all ~${fmtTokens(totalTok)} tok`,
    ...rows.map((r) => `${r.path.padEnd(width)}  ${String(r.loc).padStart(6)} lines  ${String(r.symbols).padStart(4)} sym  ~${fmtTokens(r.fullTokens)} tok`),
  ].join("\n");
}
