import type { ParseResult, SymbolKind, SymbolRecord } from "../parse/types.ts";
import { normalizeRoute } from "./routes.ts";

const CODE_EXT = /\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/i;

function routeSegment(segment: string): string | null {
  if (!segment || /^\(.*\)$/.test(segment) || segment.startsWith("@")) return null;
  let m = /^\[\[\.\.\.([^\]]+)\]\]$/.exec(segment);
  if (m) return `*${m[1]}?`;
  m = /^\[\.\.\.([^\]]+)\]$/.exec(segment);
  if (m) return `*${m[1]}`;
  m = /^\[([^\]]+)\]$/.exec(segment);
  if (m) return `:${m[1]}`;
  return segment;
}

function routePath(segments: readonly string[]): string {
  const kept: string[] = [];
  for (let segment of segments) {
    if (segment.startsWith("@") || /^\((?!\.).*\)$/.test(segment)) continue;
    while (segment.startsWith("(.)") || segment.startsWith("(..)") || segment.startsWith("(...)") ) {
      if (segment.startsWith("(...)")) {
        kept.length = 0;
        segment = segment.slice(5);
      } else if (segment.startsWith("(..)")) {
        kept.pop();
        segment = segment.slice(4);
      } else segment = segment.slice(3);
    }
    const normalized = routeSegment(segment);
    if (normalized !== null) kept.push(normalized);
  }
  return kept.length === 0 ? "/" : `/${kept.join("/")}`;
}

interface Span {
  startLine: number;
  endLine: number;
  startByte: number;
  endByte: number;
}

/**
 * The span of the handler declared at character `index`: from that line to the end of the first
 * parsed symbol starting there or after (a decorator precedes its function). Without it, a route
 * would cover its whole file, so `show` printed the file and any edit changed every route.
 */
function handlerSpan(result: ParseResult, source: string, index: number): Span {
  const startLine = source.slice(0, index).split("\n").length;
  const startByte = Buffer.byteLength(source.slice(0, source.lastIndexOf("\n", index - 1) + 1));
  const handler = result.symbols
    .filter((s) => s.kind !== "module" && s.startLine >= startLine)
    .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine)[0];
  if (handler) return { startLine, endLine: handler.endLine, startByte, endByte: handler.endByte };
  const eol = source.indexOf("\n", index);
  return { startLine, endLine: startLine, startByte, endByte: Buffer.byteLength(source.slice(0, eol < 0 ? source.length : eol)) };
}

function symbol(result: ParseResult, source: string, kind: SymbolKind, name: string, signature: string, span?: Span): SymbolRecord {
  const body = span ? Buffer.from(source).subarray(span.startByte, span.endByte).toString() : source;
  return {
    name,
    qualname: name,
    kind,
    parent: 0,
    startLine: span?.startLine ?? 1,
    endLine: span?.endLine ?? Math.max(1, result.loc),
    startByte: span?.startByte ?? 0,
    endByte: span?.endByte ?? result.size,
    signature,
    doc: "",
    exported: true,
    complexity: 1,
    sigHash: Bun.hash(signature).toString(36),
    bodyHash: Bun.hash(body).toString(36),
  };
}

function nextSymbols(result: ParseResult, source: string): SymbolRecord[] {
  if (!CODE_EXT.test(result.path)) return [];
  const parts = result.path.replaceAll("\\", "/").split("/");
  const file = parts[parts.length - 1]!.replace(CODE_EXT, "");
  const app = parts.lastIndexOf("app", parts.length - 2);
  if (app >= 0 && ["page", "layout", "route"].includes(file)) {
    const path = routePath(parts.slice(app + 1, -1));
    if (file === "page" || file === "layout") return [symbol(result, source, file, path, `${file} ${path}`)];
    const methods = [...source.matchAll(/\bexport\s+(?:(?:async\s+)?function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\b/g)].filter((m, i, all) => all.findIndex((o) => o[1] === m[1]) === i);
    return methods.map((m) => symbol(result, source, "route", `${m[1]} ${path}`, `${m[1]} ${path}`, handlerSpan(result, source, m.index)));
  }

  const pages = parts.lastIndexOf("pages", parts.length - 2);
  if (pages >= 0) {
    const rel = [...parts.slice(pages + 1, -1), file];
    if (file === "_middleware") {
      const path = routePath(rel.slice(0, -1));
      return [symbol(result, source, "middleware", path, `middleware ${path}`)];
    }
    if (file.startsWith("_")) return [];
    if (file === "index") rel.pop();
    const path = routePath(rel);
    const isApi = rel[0] === "api";
    return [symbol(result, source, isApi ? "route" : "page", isApi ? `ANY ${path}` : path, isApi ? `ANY ${path}` : `page ${path}`)];
  }

  if (file === "middleware" || file === "proxy") {
    return [symbol(result, source, file, "/", `${file} /`)];
  }
  return [];
}

function stringOption(args: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`).exec(args);
  return match?.[2] ?? "";
}

function callEnd(source: string, open: number): number {
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let i = open; i < source.length; i++) {
    const char = source[i]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'") quote = char;
    else if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return i;
  }
  return -1;
}

function firstString(args: string): string | null {
  const match = /^\s*(?:[rubf]+)?(["'])(.*?)\1/is.exec(args);
  return match?.[2] ?? null;
}

function joinedPath(...parts: string[]): string {
  return normalizeRoute("ANY", parts.filter(Boolean).join("/")).path;
}

function fastApiSymbols(result: ParseResult, source: string): SymbolRecord[] {
  if (result.lang !== "python") return [];
  const nodes = new Map<string, { app: boolean; prefix: string }>();
  const constructor = /\b([A-Za-z_]\w*)\s*=\s*(FastAPI|APIRouter)\s*\(/g;
  for (let match = constructor.exec(source); match; match = constructor.exec(source)) {
    const open = constructor.lastIndex - 1;
    const end = callEnd(source, open);
    if (end < 0) continue;
    const args = source.slice(open + 1, end);
    nodes.set(match[1]!, { app: match[2] === "FastAPI", prefix: match[2] === "APIRouter" ? stringOption(args, "prefix") : "" });
    constructor.lastIndex = end + 1;
  }
  const includes: { parent: string; child: string; prefix: string }[] = [];
  const include = /\b([A-Za-z_]\w*)\.include_router\s*\(/g;
  for (let match = include.exec(source); match; match = include.exec(source)) {
    const open = include.lastIndex - 1;
    const end = callEnd(source, open);
    if (end < 0) continue;
    const args = source.slice(open + 1, end);
    const child = /^\s*([A-Za-z_]\w*)/.exec(args)?.[1];
    if (child) includes.push({ parent: match[1]!, child, prefix: stringOption(args, "prefix") });
    include.lastIndex = end + 1;
  }

  const prefixesFor = (name: string, seen = new Set<string>()): string[] => {
    const node = nodes.get(name);
    if (!node || seen.has(name)) return [];
    const nextSeen = new Set(seen).add(name);
    if (node.app) return [node.prefix];
    const incoming = includes.filter((edge) => edge.child === name);
    if (incoming.length === 0) return [node.prefix];
    return incoming.flatMap((edge) => prefixesFor(edge.parent, nextSeen).map((parent) => joinedPath(parent, edge.prefix, node.prefix)));
  };

  const out: SymbolRecord[] = [];
  const decorator = /@([A-Za-z_]\w*)\.(get|post|put|patch|delete|options|head)\s*\(/gi;
  for (let match = decorator.exec(source); match; match = decorator.exec(source)) {
    const router = match[1]!;
    if (!nodes.has(router)) continue;
    const open = decorator.lastIndex - 1;
    const end = callEnd(source, open);
    if (end < 0) continue;
    const path = firstString(source.slice(open + 1, end));
    if (path === null) continue;
    for (const prefix of prefixesFor(router)) {
      const route = normalizeRoute(match[2]!, joinedPath(prefix, path));
      if (!out.some((item) => item.name === route.key)) out.push(symbol(result, source, "route", route.key, route.key, handlerSpan(result, source, match.index)));
    }
    decorator.lastIndex = end + 1;
  }
  return out;
}

/** Add convention-derived framework symbols to an ordinary parser result. */
export function enrichParseResult(result: ParseResult, source: string): ParseResult {
  if (result.status === "skipped" || result.symbols.length === 0) return result;
  const extra = [...nextSymbols(result, source), ...fastApiSymbols(result, source)];
  return extra.length === 0 ? result : { ...result, symbols: [...result.symbols, ...extra] };
}
