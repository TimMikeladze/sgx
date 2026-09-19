import type { ParseResult, SymbolKind, SymbolRecord } from "../parse/types.ts";
import { normalizeRoute } from "./routes.ts";

const CODE_EXT = /\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/i;

function routeSegment(segment: string): string | null {
  if (!segment || /^\(.*\)$/.test(segment) || segment.startsWith("@")) return null;
  const intercepted = /^\((?:\.{1,3})\)(.+)$/.exec(segment);
  if (intercepted) segment = intercepted[1]!;
  let m = /^\[\[\.\.\.([^\]]+)\]\]$/.exec(segment);
  if (m) return `*${m[1]}?`;
  m = /^\[\.\.\.([^\]]+)\]$/.exec(segment);
  if (m) return `*${m[1]}`;
  m = /^\[([^\]]+)\]$/.exec(segment);
  if (m) return `:${m[1]}`;
  return segment;
}

function routePath(segments: readonly string[]): string {
  const kept = segments.map(routeSegment).filter((x): x is string => x !== null);
  return kept.length === 0 ? "/" : `/${kept.join("/")}`;
}

function symbol(result: ParseResult, source: string, kind: SymbolKind, name: string, signature: string): SymbolRecord {
  return {
    name,
    qualname: name,
    kind,
    parent: 0,
    startLine: 1,
    endLine: Math.max(1, result.loc),
    startByte: 0,
    endByte: result.size,
    signature,
    doc: "",
    exported: true,
    complexity: 1,
    sigHash: Bun.hash(signature).toString(36),
    bodyHash: Bun.hash(source).toString(36),
  };
}

function nextSymbols(result: ParseResult, source: string): SymbolRecord[] {
  if (!CODE_EXT.test(result.path)) return [];
  const parts = result.path.replaceAll("\\", "/").split("/");
  const file = parts[parts.length - 1]!.replace(CODE_EXT, "");
  const app = parts[0] === "app" ? 0 : parts[0] === "src" && parts[1] === "app" ? 1 : -1;
  if (app >= 0 && ["page", "layout", "route"].includes(file)) {
    const path = routePath(parts.slice(app + 1, -1));
    if (file === "page" || file === "layout") return [symbol(result, source, file, path, `${file} ${path}`)];
    const methods = [...source.matchAll(/\bexport\s+(?:(?:async\s+)?function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\b/g)].map((m) => m[1]!).filter((m, i, all) => all.indexOf(m) === i);
    return methods.map((method) => symbol(result, source, "route", `${method} ${path}`, `${method} ${path}`));
  }

  const pages = parts[0] === "pages" ? 0 : parts[0] === "src" && parts[1] === "pages" ? 1 : -1;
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

  if ((parts.length === 1 || (parts.length === 2 && parts[0] === "src")) && (file === "middleware" || file === "proxy")) {
    return [symbol(result, source, file, "/", `${file} /`)];
  }
  return [];
}

function stringOption(args: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`).exec(args);
  return match?.[2] ?? "";
}

function joinedPath(...parts: string[]): string {
  return normalizeRoute("ANY", parts.filter(Boolean).join("/")).path;
}

function fastApiSymbols(result: ParseResult, source: string): SymbolRecord[] {
  if (result.lang !== "python") return [];
  const prefixes = new Map<string, string>();
  for (const match of source.matchAll(/\b([A-Za-z_]\w*)\s*=\s*(FastAPI|APIRouter)\s*\(([^)]*)\)/g)) {
    prefixes.set(match[1]!, match[2] === "APIRouter" ? stringOption(match[3]!, "prefix") : "");
  }
  const included = new Map<string, string>();
  for (const match of source.matchAll(/\b[A-Za-z_]\w*\.include_router\s*\(\s*([A-Za-z_]\w*)\s*([^)]*)\)/g)) {
    included.set(match[1]!, stringOption(match[2]!, "prefix"));
  }
  const out: SymbolRecord[] = [];
  const decorator = /@([A-Za-z_]\w*)\.(get|post|put|patch|delete|options|head)\s*\(\s*(["'])(.*?)\3[^)]*\)\s*\r?\n\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gims;
  for (const match of source.matchAll(decorator)) {
    const router = match[1]!;
    if (!prefixes.has(router)) continue;
    const route = normalizeRoute(match[2]!, joinedPath(included.get(router) ?? "", prefixes.get(router) ?? "", match[4]!));
    out.push(symbol(result, source, "route", route.key, route.key));
  }
  return out;
}

/** Add convention-derived framework symbols to an ordinary parser result. */
export function enrichParseResult(result: ParseResult, source: string): ParseResult {
  if (result.status === "skipped" || result.symbols.length === 0) return result;
  const extra = [...nextSymbols(result, source), ...fastApiSymbols(result, source)];
  return extra.length === 0 ? result : { ...result, symbols: [...result.symbols, ...extra] };
}
