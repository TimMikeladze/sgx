/** Bounded reads of local indexed files. Never apply indexed line numbers to a changed file. */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { repoPath } from "./paths.ts";

export const READ_BUDGET = 40000;
export const MAX_BUDGET = 120000;
export const MAX_TARGETS = 24;
const MAX_BYTES = 2_000_000;

interface Span {
  path: string;
  start: number;
  end: number;
  column?: number;
  symbol?: string;
}
interface Source {
  lines: string[];
  current: boolean;
  id: number;
}
export interface Reading extends Span {
  target: string;
  text: string;
  related: string[];
  next?: string;
  stale?: boolean;
}
export interface Batch {
  budget: number;
  readings: Reading[];
  issues: { target: string; reason: string }[];
  pending: string[];
  truncated: boolean;
}

export function checkBudget(budget: number) {
  if (!Number.isInteger(budget) || budget < 500 || budget > MAX_BUDGET) throw new Error(`budget must be 500 to ${MAX_BUDGET} characters`);
}

function resolve(graph: Graph, target: string): Span {
  const key = target.replace(/^sym:|^file:/, "");
  const hash = key.indexOf("#");
  const range = hash < 0 && /:(\d+)(?::(\d+))?(?:-(\d+))?$/.exec(key);
  const raw = hash >= 0 ? key.slice(0, hash) : range ? key.slice(0, range.index) : key;
  const path = repoPath(graph.root, raw);
  if (!path) throw new Error("outside the repository or invalid path");
  const indexed = graph.stmt("SELECT 1 FROM files WHERE path=? AND source_id IS NULL").get(path);
  if (hash < 0 && indexed) {
    if (!range) return { path, start: 1, end: Infinity };
    const start = Number(range[1]);
    const end = Number(range[3] ?? start);
    const column = Number(range[2] ?? 1);
    if (![start, end, column].every(Number.isSafeInteger) || start < 1 || end < start || column < 1) throw new Error("invalid range");
    return { path, start, end, column };
  }
  const symbol = hash >= 0 ? key.slice(hash + 1) : key;
  if (hash < 0 && (range || raw.includes("/"))) throw new Error("file is not in the local index");
  const sql = `SELECT f.path, s.qualname AS symbol, s.start_line AS start, s.end_line AS end
    FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.source_id IS NULL AND `;
  const matches = hash >= 0
    ? graph.stmt<Span>(sql + "f.path=? AND s.qualname=? ORDER BY start LIMIT 5").all(path, symbol)
    : graph.stmt<Span>(sql + "(s.handle=? OR s.qualname=? OR s.name=?) AND s.kind!='module' ORDER BY f.path,start LIMIT 5").all(symbol.toLowerCase(), symbol, symbol);
  if (!matches.length) throw new Error("no indexed file or symbol matches");
  if (matches.length > 1) throw new Error("ambiguous, choose " + matches.map(m => `${m.path}:${m.start}-${m.end}`).join(" or "));
  return matches[0]!;
}

function source(graph: Graph, path: string): Source {
  const row = graph.stmt<{ id: number; hash: string }>("SELECT id, hash FROM files WHERE path=? AND source_id IS NULL").get(path);
  if (!row || repoPath(graph.root, path) !== path) throw new Error("unavailable in this checkout");
  const file = join(graph.root, path);
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("expected a regular file up to 2 MB");
  const bytes = readFileSync(file);
  if (bytes.includes(0)) throw new Error("binary file");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return { id: row.id, lines: text.match(/[^\n]*\n|[^\n]+$/g) ?? [""], current: Bun.hash(bytes).toString(36) === row.hash };
}

/** Links point to exact definitions. Prefer dependencies used within the requested range. */
function links(graph: Graph, id: number, start: number, end: number): string[] {
  const rows = graph.stmt<{ path: string; symbol: string }>(`SELECT f.path, d.qualname AS symbol FROM symbols s
    JOIN edges e ON e.src=s.id JOIN symbols d ON d.id=e.dst JOIN files f ON f.id=d.file_id
    WHERE s.file_id=? AND e.line BETWEEN ? AND ? AND e.confidence>=0.9 AND e.src!=e.dst
      AND f.source_id IS NULL AND e.kind IN ('calls','references','extends','implements')
    GROUP BY d.id ORDER BY (s.file_id=d.file_id), min(e.line), d.id LIMIT 6`).all(id, start, end);
  return rows.map(r => r.path + "#" + r.symbol);
}

function format(r: Reading): string {
  return [`${r.path}:${r.start}${r.column ? ":" + r.column : ""}-${r.end}${r.symbol ? " #" + r.symbol : ""}`,
    ...(r.stale ? ["Source changed since indexing. Links omitted."] : []),
    ...(r.related.length ? ["Uses " + r.related.join(", ")] : []),
    ...(r.next ? ["Continue with " + r.next] : []),
    r.text].join("\n");
}

export function renderBatch(batch: Batch): string {
  const source = batch.readings.map(format).join("\n\n");
  const tail = [...batch.issues.map(e => e.target + " — " + e.reason),
    ...(batch.pending.length ? ["Over budget. Read next: " + batch.pending.join(", ")] : [])].join("\n");
  if (!tail) return source;
  const room = batch.budget - source.length - 2;
  const more = "… Increase budget for remaining targets.";
  const summary = tail.length <= room ? tail : tail.slice(0, Math.max(0, room - more.length)) + more;
  return [source, summary].filter(Boolean).join("\n\n");
}

/** Preserve raw source, including indentation and newlines. A continuation resumes at the first omitted character. */
function take(lines: string[], span: Span, size: number): Pick<Reading, "text" | "end" | "next"> {
  let text = "";
  for (let i = span.start; i <= span.end; i++) {
    const offset = i === span.start ? (span.column ?? 1) - 1 : 0;
    const line = lines[i - 1]!.slice(offset);
    if (text.length + line.length > size) {
      if (text) return { text, end: i - 1, next: `${span.path}:${i}-${span.end}` };
      const n = /[\uD800-\uDBFF]/.test(line[size - 1]!) ? size - 1 : size;
      return { text: line.slice(0, n), end: i, next: `${span.path}:${i}:${offset + n + 1}-${span.end}` };
    }
    text += line;
  }
  return { text, end: span.end };
}

export function readBatch(graph: Graph, targets: string[], budget = READ_BUDGET, withLinks = true): Batch {
  checkBudget(budget);
  if (!targets.length || targets.length > MAX_TARGETS) throw new Error(`read takes 1 to ${MAX_TARGETS} targets`);
  const batch: Batch = { budget, readings: [], issues: [], pending: [], truncated: false };
  const cache = new Map<string, Source>();
  const seen = new Set<string>();
  const jobs: { span: Span; file: Source; r: Reading; size: number }[] = [];
  for (const target of new Set(targets)) {
    try {
      const span = resolve(graph, target);
      const file = cache.get(span.path) ?? source(graph, span.path);
      cache.set(span.path, file);
      if (!file.current && span.symbol) throw new Error("symbol moved or changed, refresh with sgx index");
      if (span.start > file.lines.length || (span.column ?? 1) > Math.max(1, file.lines[span.start - 1]!.length)) throw new Error("range starts beyond source");
      span.end = Math.min(span.end, file.lines.length);
      if (span.column === 1) delete span.column;
      const key = JSON.stringify([span.path, span.start, span.column, span.end]);
      if (seen.has(key)) continue;
      seen.add(key);
      const r: Reading = { target, ...span, text: "", related: [], ...(!file.current ? { stale: true } : {}) };
      const size = file.lines.slice(span.start - 1, span.end).reduce((n, l) => n + l.length, 0) - ((span.column ?? 1) - 1);
      jobs.push({ span, file, r, size });
    } catch (err) {
      batch.issues.push({ target, reason: (err as Error).message });
    }
  }
  // Complete short reads first, split remaining space among long ones, then restore request order.
  // Only spend leftover space on links, so they never displace requested source.
  let left = budget - Math.max(54, Math.min(Math.floor(budget / 3), renderBatch(batch).length + 4));
  const sorted = [...jobs].sort((a,b) => a.size - b.size);
  for (const [i, { span, file, r }] of sorted.entries()) {
    const header = format(r).length + 2;
    const share = Math.max(Math.floor(left / (sorted.length - i)), Math.min(left, header + 128)) - header;
    if (share < 2) {
      batch.pending.push(r.target);
      continue;
    }
    let part = take(file.lines, span, share);
    if (part.next) part = take(file.lines, span, Math.max(2, share - part.next.length - 24));
    Object.assign(r, part);
    const used = format(r).length + 2;
    if (used > left) batch.pending.push(r.target);
    else left -= used;
  }
  for (const { file, r } of jobs) {
    if (batch.pending.includes(r.target)) continue;
    if (withLinks && file.current && left > 10) {
      const rel = links(graph, file.id, r.start, r.end);
      while (rel.length && rel.join(", ").length + 6 > left) rel.pop();
      if (rel.length) left -= rel.join(", ").length + 6;
      r.related = rel;
    }
    batch.readings.push(r);
  }
  batch.truncated = !!batch.pending.length || batch.readings.some(r => r.next);
  return batch;
}
