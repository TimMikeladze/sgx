/**
 * The concept vocabulary. Half of it is universal; half is derived from the repository itself, so
 * nothing has to be generated and the result is reproducible from the graph alone.
 */
import type { Graph } from "../db/graph.ts";
import { loadConfig } from "../index/config.ts";
import type { Vocabulary } from "./types.ts";

/** `choice` takes at most 255 options; this is the practical cap for one request. */
export const MAX_CONCEPTS = 96;

/** Roles that mean the same thing in every codebase. */
export const BASE_ROLES: [name: string, detail: string][] = [
  ["auth", "authentication, authorization, sessions, tokens, credentials"],
  ["persistence", "reading or writing a database, file or other store"],
  ["http-route", "an HTTP endpoint, route handler, controller or middleware"],
  ["validation", "checking that input is well formed or permitted"],
  ["serialization", "encoding or decoding between formats"],
  ["config", "configuration, settings, environment and feature flags"],
  ["logging", "logging, metrics, tracing and diagnostics"],
  ["resilience", "retries, timeouts, backoff, circuit breaking and error recovery"],
  ["cache", "caching, memoisation and invalidation"],
  ["parsing", "lexing, parsing or walking a syntax tree"],
  ["rendering", "producing user interface output"],
  ["state", "holding or updating in-memory application state"],
  ["crypto", "hashing, signing, encryption and randomness"],
  ["migration", "schema or data migration and versioning"],
  ["testing", "test code, fixtures, mocks and assertions"],
  ["build", "building, bundling, packaging and release tooling"],
];

/** Containers that hold source but are not themselves a concept: descend through them. */
const CONTAINERS = new Set(["src", "lib", "app", "apps", "packages", "pkg", "internal", "cmd", "source"]);
/** Trees that are not the product: nothing under them becomes a concept. */
const EXCLUDED = new Set(["test", "tests", "__tests__", "spec", "dist", "build", "out", "node_modules", "vendor", "target", "docs", "doc", "examples", "scripts", "fixtures"]);

const clean = (s: string): string => s.replace(/^@[^/]+\//, "").replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase();

/**
 * Directories, package names and detected flavors become concepts: a repository already says what it
 * is about in the names it chose. Directories need at least `minFiles` files to count, so a stray
 * folder does not become a concept nobody means.
 */
export function repoConcepts(graph: Graph, minFiles = 3): Map<string, string> {
  const out = new Map<string, string>();
  const dirs = new Map<string, number>();
  for (const { path } of graph.stmt<{ path: string }, []>("SELECT path FROM files WHERE is_test = 0 AND lang != ''").all()) {
    const parts = path.split("/").slice(0, -1);
    // A hidden or excluded segment disqualifies the whole path: `docs/superpowers` is not a concept
    // this repository is about, and neither is anything under `.taste`.
    if (parts.some((p) => p.startsWith(".") || EXCLUDED.has(p.toLowerCase()))) continue;
    for (let depth = 1; depth <= Math.min(3, parts.length); depth++) {
      const segs = parts.slice(0, depth).filter((p) => !CONTAINERS.has(p.toLowerCase()));
      if (segs.length === 0) continue;
      const name = clean(segs[segs.length - 1]!);
      if (name.length < 2) continue;
      dirs.set(name, (dirs.get(name) ?? 0) + 1);
    }
  }
  for (const [name, files] of [...dirs].sort((a, b) => b[1] - a[1])) {
    if (files >= minFiles) out.set(name, `code under the ${name} directory (${files} files)`);
  }
  for (const { name } of graph.stmt<{ name: string }, []>("SELECT DISTINCT name FROM packages WHERE name IS NOT NULL AND name != ''").all()) {
    const c = clean(name);
    if (c.length >= 2) out.set(c, `the ${name} package`);
  }
  for (const { flavor, label } of graph.stmt<{ flavor: string; label: string }, []>("SELECT DISTINCT flavor, label FROM flavors").all()) {
    const c = clean(flavor);
    if (c.length >= 2) out.set(c, `${label} framework code`);
  }
  return out;
}

/**
 * Base roles, then the concepts a person accepted into sgx.json (`sgx enrich --accept`), then what
 * the repository named — deduplicated, capped, deterministic.
 */
export function buildVocabulary(graph: Graph): Vocabulary {
  const concepts = new Map<string, string>();
  const kinds = new Map<string, "role" | "repo">();
  for (const [name, detail] of BASE_ROLES) {
    concepts.set(name, detail);
    kinds.set(name, "role");
  }
  for (const [name, detail] of Object.entries(loadConfig(graph.root).concepts).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (concepts.size >= MAX_CONCEPTS || concepts.has(name)) continue;
    concepts.set(name, detail);
    kinds.set(name, "repo");
  }
  for (const [name, detail] of repoConcepts(graph)) {
    if (concepts.size >= MAX_CONCEPTS) break;
    if (concepts.has(name)) continue;
    concepts.set(name, detail);
    kinds.set(name, "repo");
  }
  return { concepts, kinds };
}

export function renderVocabulary(v: Vocabulary): string {
  const rows = [...v.concepts].map(([name, detail]) => `  ${name.padEnd(18)} ${v.kinds.get(name) === "role" ? "role" : "repo"}  ${detail}`);
  return [`${v.concepts.size} concepts`, ...rows].join("\n");
}
