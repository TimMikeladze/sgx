import type { Graph } from "../db/graph.ts";

export interface RouteKey {
  method: string;
  path: string;
  key: string;
}

function normalizedPath(value: string): string {
  let path = value.trim().replace(/[?#].*$/, "");
  if (!path.startsWith("/")) path = `/${path}`;
  path = path.replace(/\/{2,}/g, "/").replace(/\/$/, "") || "/";
  path = path
    .replace(/\{([A-Za-z_]\w*):path\}/g, "*$1")
    .replace(/\{([A-Za-z_]\w*)\}/g, ":$1")
    .replace(/\[\[\.\.\.([^\]]+)\]\]/g, "*$1?")
    .replace(/\[\.\.\.([^\]]+)\]/g, "*$1")
    .replace(/\[([^\]]+)\]/g, ":$1");
  return path;
}

export function normalizeRoute(method: string, path: string): RouteKey {
  const normalizedMethod = method.trim().toUpperCase();
  const normalized = normalizedPath(path);
  return { method: normalizedMethod, path: normalized, key: `${normalizedMethod} ${normalized}` };
}

function templateMatches(template: string, actual: string): boolean {
  const want = template.split("/").filter(Boolean);
  const have = actual.split("/").filter(Boolean);
  for (let i = 0, j = 0; i < want.length; i++, j++) {
    const segment = want[i]!;
    if (segment.startsWith("*")) return segment.endsWith("?") || j < have.length;
    if (j >= have.length) return false;
    if (!segment.startsWith(":") && segment !== have[j]) return false;
  }
  return want.length === have.length;
}

/** Rebuild HTMX endpoint-reference edges against indexed framework route symbols. */
export function linkFrameworkRoutes(graph: Graph, changedFiles?: ReadonlySet<number>): void {
  void changedFiles;
  graph.stmt(
    `DELETE FROM edges WHERE kind = 'references'
     AND src IN (SELECT DISTINCT from_symbol_id FROM refs WHERE name GLOB '[A-Z]* /*')
     AND dst IN (SELECT id FROM symbols WHERE kind = 'route')`,
  ).run();
  const refs = graph.stmt<{ src: number; name: string; line: number }, []>(
    "SELECT DISTINCT from_symbol_id AS src, name, line FROM refs WHERE from_symbol_id IS NOT NULL AND name GLOB '[A-Z]* /*' ORDER BY src, name, line",
  ).all();
  const routes = graph.stmt<{ id: number; name: string }, []>("SELECT id, name FROM symbols WHERE kind = 'route' ORDER BY id").all().map((row) => {
    const space = row.name.indexOf(" ");
    return { ...row, method: row.name.slice(0, space), path: row.name.slice(space + 1) };
  });
  const insert = graph.stmt("INSERT INTO edges (src, dst, kind, confidence, line) VALUES (?, ?, 'references', ?, ?)");
  for (const ref of refs) {
    for (const match of matchRoutes(routes, ref.name)) insert.run(ref.src, match.route.id, match.confidence, ref.line);
  }
}

interface IndexedRoute {
  id: number;
  method: string;
  path: string;
}

/** Routes a `METHOD /path` reference reaches: exact paths first, else templates at 0.8. */
function matchRoutes<R extends IndexedRoute>(routes: readonly R[], name: string): { route: R; confidence: number }[] {
  const space = name.indexOf(" ");
  const parsed = normalizeRoute(name.slice(0, space), name.slice(space + 1));
  const compatible = routes.filter((route) => route.method === parsed.method || route.method === "ANY");
  const exact = compatible.filter((route) => route.path === parsed.path);
  return exact.length > 0
    ? exact.map((route) => ({ route, confidence: 1 }))
    : compatible.filter((route) => templateMatches(route.path, parsed.path)).map((route) => ({ route, confidence: 0.8 }));
}

export interface RouteRow {
  route: string;
  handle: string;
  path: string;
  line: number;
  /** Distinct endpoint references (HTMX attributes and the like) that reach this route. */
  callers: number;
}

export interface DanglingRef {
  ref: string;
  path: string;
  line: number;
}

export interface RouteReport {
  routes: RouteRow[];
  /** Endpoint references that match no indexed route: a typo, a removed handler, or an external API. */
  dangling: DanglingRef[];
}

/** Every indexed framework route with its caller count, plus the endpoint references nothing serves. */
export function routeReport(graph: Graph): RouteReport {
  const rows = graph.stmt<{ id: number; name: string; handle: string; path: string; line: number; callers: number }, []>(
    `SELECT s.id, s.name, s.handle, f.path, s.start_line AS line,
       (SELECT COUNT(DISTINCT e.src || ':' || e.line) FROM edges e WHERE e.dst = s.id AND e.kind = 'references') AS callers
     FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.kind = 'route' ORDER BY s.name, f.path`,
  ).all();
  const routes = rows.map((row) => {
    const space = row.name.indexOf(" ");
    return { id: row.id, method: row.name.slice(0, space), path: row.name.slice(space + 1) };
  });
  const refs = graph.stmt<{ name: string; path: string; line: number }, []>(
    `SELECT DISTINCT r.name, f.path, r.line FROM refs r JOIN files f ON f.id = r.file_id
     WHERE r.from_symbol_id IS NOT NULL AND r.name GLOB '[A-Z]* /*' ORDER BY f.path, r.line, r.name`,
  ).all();
  return {
    routes: rows.map((row) => ({ route: row.name, handle: row.handle, path: row.path, line: row.line, callers: row.callers })),
    dangling: refs.filter((ref) => matchRoutes(routes, ref.name).length === 0).map((ref) => ({ ref: ref.name, path: ref.path, line: ref.line })),
  };
}
