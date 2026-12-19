import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import type { Graph } from "../db/graph.ts";
import { normalizePath } from "../render/outline.ts";
import { identifiers, queryTerms, splitIdentifiers } from "../search/terms.ts";
import { rankDocs } from "./find.ts";
import { words } from "./text.ts";

interface Site {
  path: string;
  line: number;
}

interface Node extends Site {
  handle: string;
  qualname: string;
  kind: string;
}

interface Link extends Site {
  from: Node;
  to: Node;
  kind: string;
  confidence: number;
  inferred: boolean;
}

export interface TraceResult {
  query: string;
  reverse: boolean;
  depth: number;
  targets: Node[];
  match: "exact" | "field" | "search" | "none";
  steps: (Link & { depth: number })[];
  truncated: boolean;
}

const MAX_TARGETS = 24;
const MAX_STEPS = 64;
const COLUMNS = "s.handle, s.qualname, s.kind, f.path, s.start_line AS line";
const SYMBOLS = "FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.source_id IS NULL";
const SELECT = `SELECT ${COLUMNS} ${SYMBOLS}`;

function exact(graph: Graph, query: string): Node[] {
  const path = normalizePath(graph, query);
  const file = graph.stmt<Node>(`${SELECT} AND f.path = ? ORDER BY s.exported DESC, s.start_line LIMIT ?`).all(path, MAX_TARGETS + 1);
  if (file.length) return file;
  const hash = path.indexOf("#");
  if (hash !== -1) return graph.stmt<Node>(`${SELECT} AND f.path = ? AND s.qualname = ?`).all(path.slice(0, hash), path.slice(hash + 1));
  if (query.startsWith("@")) return graph.stmt<Node>(`${SELECT} AND s.handle = ?`).all(query.toLowerCase());
  return graph.stmt<Node>(`${SELECT} AND (s.name = ? OR s.qualname = ?) AND s.kind NOT IN ('module','section','key','property','selector')
    ORDER BY f.is_test, f.path, s.start_line LIMIT ?`).all(query, query, MAX_TARGETS + 1);
}

async function search(graph: Graph, query: string): Promise<Node[]> {
  // Questions about an action often describe the endpoint better than the handler's name.
  const terms = new Set(words(splitIdentifiers(query)));
  const routes = graph.stmt<Node>(`${SELECT} AND s.kind = 'route' AND f.is_test = 0 ORDER BY length(s.qualname), f.path LIMIT 2000`).all();
  const best = routes.map((r) => {
    const parts = words(splitIdentifiers(r.qualname.split(" ").slice(1).join(" "))).filter((part) => part !== "api");
    return { r, score: parts.filter((p) => terms.has(p)).length / Math.max(parts.length, 1) };
  }).sort((a, b) => b.score - a.score)[0];
  if (best && best.score > 0) return [best.r];
  const { rows } = await rankDocs(graph, query, { limit: 30 });
  const hit = rows.find((r) => ["function", "method", "route", "page", "const", "table"].includes(r.kind));
  return hit ? exact(graph, hit.key) : [];
}

type Span = Node & { end: number };
interface File {
  id: number;
  path: string;
  hash: string;
  size: number;
}

const SEND = /\b(enqueue|publish|emit|dispatch|queue\.add)\s*\(\s*["'`]([\w.:/-]{1,120})["'`]/g;
const RECEIVE = /\b(on|once|subscribe|process|consume|addEventListener)\s*\(\s*["'`]([\w.:/-]{1,120})["'`]\s*,\s*([\w$]+)?/g;
const HANDLER = /^\s*["']?([\w.:/-]+)["']?\s*:\s*(?:async\s+)?\([^)]*\)\s*=>\s*\{/;
const DB = /(?:\b(?:db|tx|trx)|^\s*|\))\.(insert|update|delete|from|join|leftJoin|innerJoin)\s*\(\s*([a-zA-Z_]\w*)\s*\)|\b(?:db|prisma)\.(\w+)\.(create|update|delete|upsert|findMany|findUnique|findFirst)\s*\(/g;
const SQL = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|FROM|JOIN)\s+["`]?([\w.]+)/gi;

function filesRoot(graph: Graph): string | undefined {
  try {
    return realpathSync(graph.root) + sep;
  } catch {
    return undefined;
  }
}

function infer(graph: Graph, result: TraceResult, field: string | undefined) {
  const links = new Map<string, Link[]>();
  const resources = new Map<string, Node>();
  for (const target of result.targets) {
    if (target.kind === "table") resources.set(`table:${target.qualname}`, target);
    if (field && ["column", "field"].includes(target.kind)) resources.set(`field:${field}`, target);
  }
  const root = filesRoot(graph);
  const files = graph.stmt<File>(`SELECT id, path, size, hash FROM files WHERE source_id IS NULL
    AND lang NOT IN ('markdown','json','yaml','css','html','') ORDER BY is_test, path LIMIT 3001`).all();
  const symbols = graph.stmt<Span>(`SELECT s.end_line AS end, ${COLUMNS} ${SYMBOLS} AND f.id = ?
    ORDER BY s.start_line, s.end_line DESC`);
  const callback = graph.stmt<Node>(`${SELECT} AND s.handle IN (
    SELECT dst.handle FROM edges e JOIN symbols src ON src.id = e.src JOIN symbols dst ON dst.id = e.dst
    WHERE src.handle = ? AND e.line BETWEEN ? AND ? AND e.kind IN ('calls','references')
    AND dst.kind IN ('function','method') AND (? IS NULL OR dst.name = ?) AND e.confidence >= 0.5
    ORDER BY e.line, e.confidence DESC LIMIT 1)`);
  let remaining = 16 * 1024 * 1024;
  let budget = 20000;

  function add(from: Node, to: Node, kind: string, path: string, line: number, confidence = 0.6) {
    if (--budget < 0) return;
    const key = result.reverse ? to.handle : from.handle;
    const rows = links.get(key) ?? [];
    rows.push({ from, to, kind, path, line, confidence, inferred: true });
    links.set(key, rows);
  }

  function resource(kind: string, name: string, path: string, line: number): Node {
    const handle = `${kind}:${name}`;
    if (!resources.has(handle)) resources.set(handle, { handle, kind, qualname: name, path, line });
    return resources.get(handle)!;
  }

  const assignment = field && new RegExp(String.raw`\.${field}\s*=(?!=|>)`);
  const fieldRE = field && new RegExp(String.raw`(?:\.\s*\b${field}\b|\b${field}\s*:|["']${field}["']\s*(?::|\]))`);
  for (const [i, file] of files.entries()) {
    const { path, size } = file;
    if (!root || i >= 3000 || size > remaining || budget <= 0) {
      result.truncated = true;
      break;
    }
    remaining -= size;
    const spans = symbols.all(file.id);
    for (const route of spans.filter((s) => s.kind === "route" || s.kind === "page")) {
      const handler = spans.find((s) => ["function", "method"].includes(s.kind) && s.line >= route.line && s.end <= route.end);
      if (handler) add(route, handler, "handles", path, route.line, 0.8);
    }
    let lines: string[];
    try {
      const absolute = realpathSync(join(root, path));
      if (!absolute.startsWith(root) || statSync(absolute).size !== size) {
        result.truncated = true;
        continue;
      }
      const bytes = readFileSync(absolute);
      if (Bun.hash(bytes).toString(36) !== file.hash) {
        result.truncated = true;
        continue;
      }
      lines = bytes.toString().split("\n");
    } catch {
      result.truncated = true;
      continue;
    }
    const scopes: Span[] = [];
    let next = 0;
    for (const [index, text] of lines.entries()) {
      const line = index + 1;
      while (next < spans.length && spans[next]!.line <= line) {
        const s = spans[next++]!;
        if (!["page", "layout", "route", "middleware", "proxy"].includes(s.kind)) scopes.push(s);
      }
      while (scopes.length && scopes.at(-1)!.end < line) scopes.pop();
      const owner = scopes.at(-1);
      if (budget <= 0) {
        result.truncated = true;
        break;
      }
      if (!owner || /^\s*(?:\/\/|\/\*|\*|#|--)/.test(text) || text.length > 4096) continue;
      if (field && fieldRE && assignment && text.includes(field) && fieldRE.test(text)) {
        const target = resource("field", field, path, line);
        const declares = /^(?:type|interface|column)$/.test(owner.kind) || /=\s*\w+Table\s*\(/.test(lines[owner.line - 1] ?? "");
        if (declares && target.handle.startsWith("field:") && !links.get(target.handle)?.some((e) => e.kind.startsWith("declar"))) Object.assign(target, { path, line });
        const reads = (text.includes(`.${field}`) || text.includes(`["${field}"]`) || text.includes(`['${field}']`)) && !assignment.test(text);
        const kind = declares ? "declares" : reads ? "reads" : "sets";
        if (result.reverse) add(owner, target, kind, path, line, 0.5);
        else add(target, owner, kind === "reads" ? "read by" : kind === "sets" ? "set by" : "declared by", path, line, 0.5);
      }
      for (const m of text.matchAll(SEND)) {
        const kind = m[1] === "enqueue" || m[1] === "queue.add" ? "job" : "event";
        add(owner, resource(kind, m[2]!, path, line), kind === "job" ? "enqueues" : "emits", path, line);
      }
      for (const m of text.matchAll(RECEIVE)) {
        const kind = ["process", "consume"].includes(m[1]!) ? "job" : "event";
        const name = m[3] ?? null;
        const fn = callback.get(owner.handle, line, line, name, name);
        add(resource(kind, m[2]!, path, line), fn ?? owner, "handled by", path, line);
      }
      const key = HANDLER.exec(text)?.[1];
      if (key && !["function", "method"].includes(owner.kind)) {
        // A dispatch table shares one enclosing symbol. Keep the calls inside its matching entry.
        let end = line;
        while (!text.includes("}") && end < Math.min(lines.length, line + 12) && !/^\s*\}/.test(lines[end]!)) end++;
        const fn = callback.get(owner.handle, line, end, null, null);
        if (fn) add(resource("job", key, path, line), fn, "handled by", path, line, 0.5);
      }
      const schema = /\b(?:const|let|var)\s+(\w+)\s*=\s*\w+Table\s*\(/.exec(text);
      if (schema) {
        const table = resource("table", schema[1]!, path, line);
        if (table.handle.startsWith("table:")) Object.assign(table, { path, line });
      }
      const access = (op: string, name: string) => {
        const writes = /^(?:create|insert|update|delete|upsert)/i.test(op);
        const table = resource("table", name, path, line);
        if (writes || result.reverse) add(owner, table, writes ? "writes" : "reads", path, line);
        else add(table, owner, "read by", path, line);
      };
      for (const m of text.matchAll(DB)) access((m[1] ?? m[4])!, (m[2] ?? m[3])!);
      if (path.endsWith(".sql") || /\b(?:SELECT|UPDATE|INSERT|DELETE)\b/.test(text)) {
        for (const m of text.matchAll(SQL)) access(m[1]!, m[2]!);
      }
    }
  }
  return { links, resources };
}

function indexed(graph: Graph, node: Node, reverse: boolean): Link[] {
  if (!node.handle.startsWith("@")) return [];
  const [source, destination] = reverse ? ["dst", "src"] : ["src", "dst"];
  const rows = graph.stmt<Node & { via: string; confidence: number; at: number }>(
    `SELECT s.handle, s.qualname, s.kind, f.path, s.start_line AS line, e.kind AS via, e.confidence, e.line AS at
     FROM edges e JOIN symbols s ON e.${destination} = s.id JOIN files f ON f.id = s.file_id
     WHERE e.${source} = (SELECT id FROM symbols WHERE handle = ?) AND f.source_id IS NULL
       AND e.kind != 'tests' AND (e.confidence >= 0.8 OR (e.confidence >= 0.5 AND e.kind = 'calls' AND EXISTS (
         SELECT 1 FROM refs r WHERE r.from_symbol_id = e.src AND r.line = e.line AND r.member_of IS NULL
         AND r.name = (SELECT name FROM symbols WHERE id = e.dst))))
     ORDER BY e.kind = 'calls' DESC, e.confidence DESC, e.line, f.path LIMIT 65`,
  ).all(node.handle);
  return rows.map(({ via, confidence, at, ...other }) => {
    const [from, to] = reverse ? [other, node] : [node, other];
    return { from, to, kind: via, confidence, path: from.path, line: at || from.line, inferred: confidence < 0.9 };
  });
}

export async function trace(graph: Graph, query: string, options: { reverse?: boolean; depth?: number } = {}): Promise<TraceResult> {
  const reverse = options.reverse ?? false;
  const depth = Number.isFinite(options.depth) ? Math.min(10, Math.max(1, Math.floor(options.depth!))) : 8;
  const result: TraceResult = { query, reverse, depth, targets: [], steps: [], truncated: false, match: "none" };
  const input = query.trim().replace(/^`(.*)`$/, "$1").replace(/\(\)$/, "");
  if (!input) return result;
  const named = identifiers(input)[0] ?? input.match(/`(\w+)`/)?.[1];
  let targets = exact(graph, input);
  if (!targets.length && named && /\s/.test(input)) targets = exact(graph, named);
  if (!targets.length && (/^(?:@|\.?\.?\/)|#/.test(input) || /\.(?:ts|tsx|js|jsx|py|go|rs|sql)$/.test(input))) return result;
  result.targets = targets.slice(0, MAX_TARGETS);
  const first = targets[0];
  let field = first
    ? ["field", "column"].includes(first.kind) ? first.qualname.split(".").at(-1) : undefined
    : /\s/.test(input) ? named : input.split(".").at(-1);
  if (!field || !/^[a-zA-Z_]\w*$/.test(field)) field = undefined;
  const { links, resources } = infer(graph, result, field);
  const data = resources.get(`job:${input}`) ?? resources.get(`event:${input}`) ?? resources.get(`table:${input}`) ?? resources.get(`field:${field}`);
  if (targets.length) {
    result.match = "exact";
    // A table declaration can be both a code symbol and the endpoint of a query.
    for (const t of result.targets) {
      const table = resources.get(`table:${t.qualname}`);
      if (!table || table === t || table.path !== t.path || table.line !== t.line) continue;
      const accesses = (links.get(table.handle) ?? []).map((link) => reverse ? { ...link, to: t } : { ...link, from: t });
      links.set(t.handle, [...accesses, ...(links.get(t.handle) ?? [])]);
    }
  } else if (data) {
    result.match = data.kind === "field" ? "field" : "exact";
    targets = [data];
  } else if (queryTerms(input).length && /\s/.test(input)) {
    targets = await search(graph, input);
    if (targets.length) result.match = "search";
  }
  result.targets = targets.slice(0, MAX_TARGETS);
  if (targets.length > MAX_TARGETS) result.truncated = true;
  const seen = new Set(result.targets.map((t) => t.handle));
  const fileTarget = result.targets.some((t) => t.kind === "module");
  const paths = new Map<string, TraceResult["steps"][number]>();
  const messages = new Set<string>();
  const limit = MAX_STEPS * 6;
  let frontier = result.targets;
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next: Node[] = [];
    for (const node of frontier) {
      const refs = indexed(graph, node, reverse);
      if (refs.length > MAX_STEPS) result.truncated = true;
      const neighbors = [...(links.get(node.handle) ?? []), ...refs];
      for (const edge of neighbors) {
        const other = reverse ? edge.from : edge.to;
        if (seen.has(other.handle)) {
          if (fileTarget && d === 1 && !paths.has(other.handle) && node.path === other.path && node.handle !== other.handle && result.steps.length < MAX_TARGETS) {
            result.steps.push({ ...edge, depth: d });
          }
          continue;
        }
        seen.add(other.handle);
        paths.set(other.handle, { ...edge, depth: d });
        if (messages.has(node.handle) || other.kind === "job" || other.kind === "event") messages.add(other.handle);
        if (paths.size >= limit) break;
        // Imports and type references are useful evidence but expanding them obscures the call path.
        if (reverse || !["imports", "references"].includes(edge.kind) || other.kind === "function") next.push(other);
      }
      if (paths.size >= limit) break;
    }
    if (paths.size >= limit) break;
    frontier = next.sort((a, b) => Number(messages.has(b.handle)) - Number(messages.has(a.handle)));
  }

  // Keep an entire handoff path together when unrelated branches exhaust the output budget.
  const chosen = new Set<string>();
  function include(handle: string) {
    const step = paths.get(handle);
    if (!step || chosen.has(handle)) return;
    include((reverse ? step.to : step.from).handle);
    if (chosen.size + result.steps.length < MAX_STEPS) chosen.add(handle);
  }
  for (const [handle, step] of paths) if (step.depth === 1) include(handle);
  for (const handle of messages) include(handle);
  for (const [handle, step] of paths) if (step.kind === "calls" || step.kind === "writes") include(handle);
  for (const handle of paths.keys()) include(handle);
  result.steps.push(...[...paths].filter(([handle]) => chosen.has(handle)).map(([, step]) => step));
  if (paths.size > chosen.size) result.truncated = true;
  return result;
}

export function renderTrace(result: TraceResult): string {
  if (!result.targets.length) return `No trace target found for "${result.query}"`;
  const label = (node: Node) => node.qualname || node.path;
  const lines = [`${result.reverse ? "Impact" : "Trace"} (${result.match})`];
  for (const t of result.targets) lines.push(`${t.kind} ${label(t)}  ${t.path}:${t.line}`);
  for (const step of result.steps) {
    const { from, to, kind, confidence, inferred, depth, path, line } = step;
    const other = result.reverse ? from : to;
    lines.push(`${depth}  ${label(from)} --${kind}--> ${label(to)}  ${path}:${line}  [${inferred ? "inferred" : "resolved"} ${confidence}]${other.path !== path ? `  ${other.path}:${other.line}` : ""}`);
  }
  if (!result.steps.length) lines.push("No matching links in the index.");
  if (result.truncated) lines.push("Partial trace. Some files or links were skipped.");
  return lines.join("\n");
}
