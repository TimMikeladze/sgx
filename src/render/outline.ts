import { relative, resolve, isAbsolute } from "node:path";
import type { Graph } from "../db/graph.ts";
import { fmtTokens, plural } from "./tokens.ts";
import { renderFileOutline, Sources, type FileOutline } from "./symbols.ts";

export interface OutlineResult {
  /** The normalised target: a file path or a directory prefix ending in `/`. */
  target: string;
  files: FileOutline[];
  text: string;
}

interface FileRow {
  id: number;
  path: string;
  lang: string;
  loc: number;
  size: number;
}

/** Repo-relative form of a user-supplied path (`./src/a.ts`, absolute under the root, trailing `/`). */
export function normalizePath(graph: Graph, input: string): string {
  let p = input;
  if (isAbsolute(p)) p = relative(graph.root, p);
  else if (p.startsWith("./") || p.startsWith("../")) p = relative(graph.root, resolve(graph.root, p));
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * Outline of a file or of every file under a directory (docs/spec.md §4). Directory outlines skip
 * files with no symbols and no known language. Returns undefined when nothing in the index matches.
 */
export function outline(graph: Graph, input: string, sources = new Sources(graph.root)): OutlineResult | undefined {
  const path = normalizePath(graph, input);
  const one = graph.stmt<FileRow, [string]>("SELECT id, path, lang, loc, size FROM files WHERE path = ?").get(path);
  if (one) {
    const f = renderFileOutline(graph, one, sources);
    return { target: path, files: [f], text: f.text };
  }
  const prefix = path === "" || path === "." ? "" : `${path}/`;
  const rows = graph
    .stmt<FileRow, [string, number]>(
      "SELECT id, path, lang, loc, size FROM files WHERE substr(path, 1, ?2) = ?1 AND (lang != '' OR EXISTS (SELECT 1 FROM symbols s WHERE s.file_id = files.id AND s.kind != 'module')) ORDER BY path",
    )
    .all(prefix, prefix.length);
  if (rows.length === 0) return undefined;
  const files = rows.map((r) => renderFileOutline(graph, r, sources));
  const outlineTokens = files.reduce((n, f) => n + f.outlineTokens, 0);
  const fullTokens = files.reduce((n, f) => n + f.fullTokens, 0);
  const header = `${prefix || "./"} · ${plural(files.length, "file")} · outline ~${fmtTokens(outlineTokens)} tok (full ~${fmtTokens(fullTokens)})`;
  return { target: prefix, files, text: [header, ...files.map((f) => `\n${f.text}`)].join("\n") };
}

/**
 * The indexed paths closest to one that matched nothing (docs/routing.md §Four rules, rule 1).
 * A misspelt or moved path used to come back as a bare failure, which sends the agent to `ls`;
 * the basename is almost always right, so the near misses are almost always the answer.
 */
export function nearestPaths(graph: Graph, input: string, limit = 5): string[] {
  const path = normalizePath(graph, input);
  const parts = path.split("/");
  const base = (parts.pop() ?? path).toLowerCase();
  const stem = base.replace(/\.[^.]+$/, "");
  const dir = parts.join("/");
  const cap = Math.max(1, Math.min(limit, 20));
  const like = (sql: string, ...args: string[]) =>
    graph.stmt<{ path: string }, any[]>(`SELECT path FROM files WHERE ${sql} ORDER BY length(path), path LIMIT ${cap}`).all(...args).map((r) => r.path);

  const out: string[] = [];
  const add = (paths: string[]) => {
    for (const p of paths) if (!out.includes(p) && out.length < limit) out.push(p);
  };
  // The basename is usually right and the directory usually wrong, so try the name first, then
  // the stem, and only then fall back to whatever sits in the directory that was named.
  if (base) add(like("instr(lower(path), ?1) > 0", base));
  if (stem && stem !== base) add(like("instr(lower(path), ?1) > 0", stem));
  if (dir) add(like("substr(path, 1, ?1) = ?2", String(dir.length + 1), `${dir}/`));
  return out;
}

/** Outlines of several paths in one answer, so ten files are one call rather than ten. */
export function outlineAll(graph: Graph, inputs: string[]): { text: string; missing: string[] } {
  const sources = new Sources(graph.root);
  const parts: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    const result = outline(graph, input, sources);
    if (!result) {
      missing.push(input);
      continue;
    }
    if (seen.has(result.target)) continue;
    seen.add(result.target);
    parts.push(result.text);
  }
  return { text: parts.join("\n\n"), missing };
}
