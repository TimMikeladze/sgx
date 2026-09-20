/**
 * Concepts across a workspace. Each repository judges its own symbols against its own vocabulary, so
 * the same idea can carry the same concept name in two repositories without either knowing about the
 * other — which is what makes a workspace-wide answer possible without a second pass.
 *
 * Cross-repo links stay package-name matches; this adds the *conceptual* neighbours those links
 * cannot see: two repositories doing auth are related whether or not one imports the other.
 */
import { matchConcepts, type ConceptMatch } from "../semantic/query.ts";
import { symbolsOfConcept, listConcepts, type ConceptHit } from "../semantic/store.ts";
import type { OfRepo } from "./federate.ts";
import type { OpenScope } from "./scope.ts";

export interface WorkspaceConcept {
  concept: string;
  detail: string;
  /** Symbols carrying it, per repository, and in total. */
  repos: { repo: string; symbols: number }[];
  symbols: number;
  /** True when more than one repository uses it: the concepts a workspace actually shares. */
  shared: boolean;
}

/** Every concept in the scope, merged by name, most used first. */
export function workspaceConcepts(scope: OpenScope): WorkspaceConcept[] {
  const merged = new Map<string, WorkspaceConcept>();
  for (const repo of scope.repos) {
    for (const c of listConcepts(repo.graph, { used: true })) {
      const e = merged.get(c.name) ?? { concept: c.name, detail: c.detail, repos: [], symbols: 0, shared: false };
      e.repos.push({ repo: repo.slug, symbols: c.symbols });
      e.symbols += c.symbols;
      if (!e.detail) e.detail = c.detail;
      merged.set(c.name, e);
    }
  }
  const out = [...merged.values()].map((c) => ({ ...c, shared: c.repos.length > 1 }));
  out.sort((a, b) => Number(b.shared) - Number(a.shared) || b.symbols - a.symbols || (a.concept < b.concept ? -1 : 1));
  return out;
}

export interface FederatedWhere {
  workspace: string;
  query: string;
  concepts: ConceptMatch[];
  hits: OfRepo<ConceptHit>[];
  /** Repositories in the scope that have no semantic layer yet. */
  unenriched: string[];
}

/**
 * A concept question across every repository. Each repository matches the question against its own
 * vocabulary, so a concept only one repository knows about still answers there.
 */
export function federatedWhere(scope: OpenScope, query: string, opts: { limit?: number; min?: number; concepts?: ConceptMatch[] } = {}): FederatedWhere {
  const limit = Math.max(1, Math.min(opts.limit ?? 30, 200));
  const hits: OfRepo<ConceptHit>[] = [];
  const concepts = new Map<string, ConceptMatch>();
  const unenriched: string[] = [];
  for (const repo of scope.repos) {
    if (listConcepts(repo.graph, { used: true }).length === 0) {
      unenriched.push(repo.slug);
      continue;
    }
    const matched = opts.concepts ?? matchConcepts(repo.graph, query);
    for (const m of matched) {
      const existing = concepts.get(m.concept);
      if (existing) existing.symbols += m.symbols;
      else concepts.set(m.concept, { ...m });
      for (const hit of symbolsOfConcept(repo.graph, m.concept, { limit, min: opts.min })) hits.push({ ...hit, repo: repo.slug });
    }
  }
  hits.sort((a, b) => b.confidence - a.confidence || (a.repo < b.repo ? -1 : 1) || (a.path < b.path ? -1 : 1));
  return {
    workspace: scope.workspace,
    query,
    concepts: [...concepts.values()].sort((a, b) => b.score - a.score || b.symbols - a.symbols),
    hits: hits.slice(0, limit),
    unenriched,
  };
}

export interface ConceptNeighbour {
  concept: string;
  repos: string[];
  symbols: number;
}

/**
 * Repositories that share a concept. This is the conceptual sibling of `links`: `links` says "app
 * imports @acme/ui", this says "app and ui both do auth", which no import records.
 */
export function conceptNeighbours(scope: OpenScope, minRepos = 2): ConceptNeighbour[] {
  return workspaceConcepts(scope)
    .filter((c) => c.repos.length >= minRepos)
    .map((c) => ({ concept: c.concept, repos: c.repos.map((r) => r.repo).sort(), symbols: c.symbols }));
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function renderFederatedWhere(r: FederatedWhere): string {
  const note = r.unenriched.length > 0 ? `\n· not enriched: ${r.unenriched.join(", ")} (sgx enrich --repo <name>)` : "";
  if (r.concepts.length === 0) return `no concept matches '${r.query}' in workspace ${r.workspace}${note}`;
  if (r.hits.length === 0) return `${r.concepts.map((c) => c.concept).join(", ")} · no symbol above the confidence threshold${note}`;
  const rw = Math.max(...r.hits.map((h) => h.repo.length));
  const nw = Math.max(...r.hits.map((h) => (h.qualname || h.name).length));
  return [
    `${r.concepts.map((c) => `${c.concept} (${c.symbols})`).join(" · ")} · ${r.hits.length} symbols across ${new Set(r.hits.map((h) => h.repo)).size} repositories`,
    ...r.hits.map((h) => `${h.repo.padEnd(rw)}  ${h.handle} ${pct(h.confidence).padStart(4)} ${h.concept.padEnd(12)} ${(h.qualname || h.name).padEnd(nw)}  ${h.path}:${h.line}`),
  ].join("\n") + note;
}

export function renderConceptNeighbours(rows: ConceptNeighbour[]): string {
  if (rows.length === 0) return "no concept is shared by two repositories";
  const w = Math.max(...rows.map((r) => r.concept.length));
  return rows.map((r) => `${r.concept.padEnd(w)}  ${String(r.symbols).padStart(5)} symbols  ${r.repos.join(", ")}`).join("\n");
}
