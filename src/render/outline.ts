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
