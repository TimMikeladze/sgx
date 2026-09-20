import type { Graph } from "../db/graph.ts";
import { git, gitHeadFast } from "../git/git.ts";

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted";
  /** 1-based inclusive line ranges on the new side; the whole file for added files. */
  hunks: [number, number][];
}

const WHOLE_FILE: [number, number] = [1, Number.MAX_SAFE_INTEGER];

/** Parse `git diff -U0 --no-renames` output into changed files with new-side hunks. */
export function parseDiff(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let cur: ChangedFile | undefined;
  let oldPath = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      cur = undefined;
      oldPath = "";
    } else if (line.startsWith("--- ")) {
      oldPath = line.startsWith("--- a/") ? line.slice(6) : "";
    } else if (line.startsWith("+++ ")) {
      const path = line.startsWith("+++ b/") ? line.slice(6) : "";
      cur = path ? { path, status: oldPath ? "modified" : "added", hunks: [] } : { path: oldPath, status: "deleted", hunks: [] };
      if (cur.path) files.push(cur);
    } else if (line.startsWith("@@") && cur && cur.status !== "deleted") {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      // A pure deletion (count 0) sits between `start` and `start + 1`.
      cur.hunks.push(count === 0 ? [Math.max(1, start), start + 1] : [start, start + count - 1]);
    }
  }
  return files;
}

/**
 * Files changed in the working tree relative to HEAD (`git diff HEAD`), untracked files included
 * as wholly added. Without a HEAD commit every non-ignored file counts as added. Sorted by path.
 */
export async function workingChanges(root: string): Promise<ChangedFile[]> {
  const byPath = new Map<string, ChangedFile>();
  // HEAD comes from the filesystem, and the three git commands are independent of each other, so
  // they run together. Sequentially this cost four subprocess spawns — ~53 ms — on the post-edit
  // hook's critical path, and on every `check`, `impact --diff` and `tests --diff`.
  const hasHead = (await gitHeadFast(root)) !== undefined;
  const [d, ns, un] = await Promise.all([
    hasHead ? git(root, ["-c", "core.quotepath=false", "diff", "HEAD", "-U0", "--no-renames", "--no-color", "--no-ext-diff"]) : null,
    hasHead ? git(root, ["-c", "core.quotepath=false", "diff", "HEAD", "--name-status", "--no-renames", "-z"]) : null,
    git(root, ["ls-files", hasHead ? "-o" : "-co", "--exclude-standard", "-z"]),
  ]);
  if (d?.code === 0) for (const f of parseDiff(d.stdout)) byPath.set(f.path, f);
  // Binary files carry no hunks; `--name-status` catches them (and mode-only changes).
  if (ns?.code === 0) {
    const parts = ns.stdout.split("\0");
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const path = parts[i + 1]!;
      if (path && !byPath.has(path)) byPath.set(path, { path, status: parts[i] === "A" ? "added" : parts[i] === "D" ? "deleted" : "modified", hunks: [] });
    }
  }
  if (un.code === 0) {
    for (const path of un.stdout.split("\0").filter(Boolean)) if (!byPath.has(path)) byPath.set(path, { path, status: "added", hunks: [WHOLE_FILE] });
  }
  for (const f of byPath.values()) if (f.status === "added" && f.hunks.length === 0) f.hunks.push(WHOLE_FILE);
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface SymLite {
  id: number;
  handle: string;
  name: string;
  qualname: string;
  kind: string;
  path: string;
  fileId: number;
  startLine: number;
  endLine: number;
  parentId: number | null;
  signature: string;
  sigHash: string;
  exported: boolean;
  isTest: boolean;
}

interface Row {
  id: number;
  handle: string;
  name: string;
  qualname: string;
  kind: string;
  path: string;
  file_id: number;
  start_line: number;
  end_line: number;
  parent_id: number | null;
  signature: string;
  sig_hash: string;
  exported: number;
  is_test: number;
}

const toLite = (r: Row): SymLite => ({
  id: r.id,
  handle: r.handle,
  name: r.name,
  qualname: r.qualname,
  kind: r.kind,
  path: r.path,
  fileId: r.file_id,
  startLine: r.start_line,
  endLine: r.end_line,
  parentId: r.parent_id,
  signature: r.signature,
  sigHash: r.sig_hash,
  exported: r.exported === 1,
  isTest: r.is_test === 1,
});

export const LITE_COLS = `s.id, s.handle, s.name, s.qualname, s.kind, f.path, s.file_id, s.start_line, s.end_line, s.parent_id,
  s.signature, s.sig_hash, s.exported, f.is_test`;

/** Symbols of the given file paths in source order (module symbol first). Unindexed paths are skipped. */
export function symbolsOfFiles(graph: Graph, paths: string[]): SymLite[] {
  if (paths.length === 0) return [];
  return graph
    .stmt<Row, [string]>(
      `SELECT ${LITE_COLS} FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE f.path IN (SELECT value FROM json_each(?)) ORDER BY f.path, s.start_byte, s.id`,
    )
    .all(JSON.stringify(paths))
    .map(toLite);
}

/** Symbols by row id (one query), ordered by path and position. */
export function symbolsByIds(graph: Graph, ids: number[]): SymLite[] {
  if (ids.length === 0) return [];
  return graph
    .stmt<Row, [string]>(
      `SELECT ${LITE_COLS} FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.id IN (SELECT value FROM json_each(?)) ORDER BY f.path, s.start_byte, s.id`,
    )
    .all(JSON.stringify(ids))
    .map(toLite);
}

/**
 * The innermost symbols whose line ranges intersect the changed files' hunks; a hunk outside every
 * symbol (imports, top-level statements) counts as a change to the file's module symbol.
 */
export function changedSymbols(graph: Graph, changes: ChangedFile[]): SymLite[] {
  const live = changes.filter((c) => c.status !== "deleted");
  const syms = symbolsOfFiles(graph, live.map((c) => c.path));
  const byPath = new Map<string, SymLite[]>();
  for (const s of syms) (byPath.get(s.path) ?? byPath.set(s.path, []).get(s.path)!).push(s);
  const out: SymLite[] = [];
  for (const c of live) {
    const all = byPath.get(c.path) ?? [];
    const hit = (s: SymLite) => c.hunks.some(([a, b]) => s.startLine <= b && s.endLine >= a);
    const real = all.filter((s) => s.kind !== "module");
    const hits = real.filter(hit);
    const leaves = hits.filter((s) => !hits.some((o) => o.parentId === s.id));
    if (leaves.length > 0) out.push(...leaves);
    else if (c.hunks.length > 0) {
      const mod = all.find((s) => s.kind === "module");
      if (mod) out.push(mod);
    }
  }
  return out;
}
