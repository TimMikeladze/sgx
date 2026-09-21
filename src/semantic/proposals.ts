/**
 * C: concept proposals (docs/superpowers/plans/2026-09-21-second-model-proposal.md §6). The host
 * agent, not a pass sgx pays for: `sgx enrich --propose` prints the materials — the vocabulary, the
 * questions routing found no concept for, the symbols whose best concept is weak, and names by
 * directory — and the agent writes up to N proposals to `.sgx/concepts.suggest.md` as unticked
 * boxes. A person ticks the ones to keep; `sgx enrich --accept` adds only those to sgx.json, where
 * `buildVocabulary` treats them like any repository-derived concept. Nothing is accepted by itself.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { SGX_DIR } from "../db/graph.ts";
import { ELIGIBLE_WHERE, listConcepts } from "./store.ts";
import { BASE_ROLES, buildVocabulary } from "./taxonomy.ts";

export const SUGGEST_FILE = join(SGX_DIR, "concepts.suggest.md");
export const DEFAULT_PROPOSALS = 8;
/** A symbol whose best concept is below this is one the vocabulary fits poorly. */
export const WEAK_TOP = 0.5;
const NAMES_PER_DIR = 12;
const QUESTIONS_LISTED = 30;

/** The agent's brief: everything it needs to propose concepts, and the exact format to answer in. */
export function proposalMaterials(graph: Graph, opts: { max?: number } = {}): string {
  const max = opts.max ?? DEFAULT_PROPOSALS;
  const used = listConcepts(graph, { used: true });
  const vocabulary = buildVocabulary(graph);
  const width = Math.max(4, ...[...vocabulary.concepts.keys()].map((n) => n.length));
  const counts = new Map(used.map((c) => [c.name, c.symbols]));

  const abstained = graph
    .stmt<{ text: string; abstain: number }, []>(
      "SELECT text, abstain FROM route_cache WHERE abstain >= coalesce(json_extract(concepts, '$[0].confidence'), 0) ORDER BY ts DESC",
    )
    .all();
  const weak = graph
    .stmt<{ path: string; name: string; top: number }, [number]>(
      `SELECT f.path, coalesce(nullif(s.qualname, ''), s.name) AS name, max(sc.confidence) AS top
       FROM symbol_concepts sc JOIN symbols s ON s.id = sc.symbol_id JOIN files f ON f.id = s.file_id
       GROUP BY sc.symbol_id HAVING top < ? ORDER BY f.path, s.start_line`,
    )
    .all(WEAK_TOP);
  const all = graph
    .stmt<{ path: string; name: string }, []>(
      `SELECT f.path, coalesce(nullif(s.qualname, ''), s.name) AS name FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE ${ELIGIBLE_WHERE} AND s.qualname NOT LIKE '%.%' ORDER BY f.path, s.start_line`,
    )
    .all();

  const byDir = (rows: { path: string; name: string }[]) => {
    const out = new Map<string, string[]>();
    for (const r of rows) {
      const d = dirname(r.path);
      let list = out.get(d);
      if (!list) out.set(d, (list = []));
      list.push(r.name);
    }
    return [...out].sort(([a], [b]) => (a < b ? -1 : 1));
  };
  const dirLine = ([d, names]: [string, string[]]) => `- ${d}/ (${names.length}): ${names.slice(0, NAMES_PER_DIR).join(", ")}${names.length > NAMES_PER_DIR ? ", …" : ""}`;

  return [
    `# Concept proposals · ${basename(graph.root)} · epoch ${graph.epoch()}`,
    "",
    `Propose up to ${max} new concepts for this repository's vocabulary, where the evidence below shows it is thin.`,
    "A concept is a responsibility several symbols share, named in one lowercase word or kebab-case, with one line of criteria a judge can apply to a single symbol without seeing the rest of the repository.",
    "Do not duplicate or rename a concept in the vocabulary below. A proposal may reuse a directory concept's name only to give it better criteria than `code under the … directory`.",
    `Write the proposals to ${SUGGEST_FILE}, one per line, unticked, in exactly this form:`,
    "",
    "- [ ] **name** — criteria a judge can apply to one symbol · evidence: path/one.ts, path/two.ts",
    "",
    "A person ticks the ones to keep and runs `sgx enrich --accept`. Nothing is accepted automatically.",
    "",
    "## Current vocabulary",
    ...[...vocabulary.concepts].map(([name, detail]) => `- ${name.padEnd(width)} ${String(counts.get(name) ?? 0).padStart(5)}  ${detail}`),
    "",
    `## Questions no concept covered (${abstained.length}; the model chose "none of these")`,
    ...(abstained.length === 0 ? ["- none recorded yet"] : abstained.slice(0, QUESTIONS_LISTED).map((q) => `- "${q.text}"`)),
    "",
    `## Symbols whose best concept is weak (top probability < ${WEAK_TOP}; ${weak.length})`,
    ...(weak.length === 0 ? ["- none"] : byDir(weak).map(dirLine)),
    "",
    "## Every directory, with its top-level symbols",
    ...byDir(all).map(dirLine),
  ].join("\n");
}

export interface Proposal {
  name: string;
  detail: string;
  ticked: boolean;
}

/** `- [x] **name** — criteria · evidence: …` lines. Anything else in the file is ignored. */
export function parseProposals(text: string): Proposal[] {
  const out: Proposal[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*[-*]\s*\[( |x|X)\]\s*\*\*([^*]+)\*\*\s*[—–:-]+\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const detail = m[3]!.replace(/\s*·\s*evidence:.*$/i, "").trim();
    out.push({ name: m[2]!.trim(), detail, ticked: m[1] !== " " });
  }
  return out;
}

export interface AcceptResult {
  accepted: { name: string; detail: string }[];
  rejected: { name: string; reason: string }[];
  /** Unticked proposals, left for a person to decide. */
  pending: number;
}

const NAME = /^[a-z][a-z0-9-]{1,31}$/;

/**
 * Add the ticked proposals to sgx.json's `concepts`, preserving every other key. A base role cannot
 * be redefined, and a name must be a concept name, not a sentence.
 */
export function acceptProposals(root: string, text: string): AcceptResult {
  const roles = new Set(BASE_ROLES.map(([n]) => n));
  const proposals = parseProposals(text);
  const result: AcceptResult = { accepted: [], rejected: [], pending: proposals.filter((p) => !p.ticked).length };
  const file = join(root, "sgx.json");
  let raw: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed === "object" && parsed !== null) raw = parsed as Record<string, unknown>;
    } catch {
      throw new Error("sgx.json is not valid JSON; fix it before accepting concepts");
    }
  }
  const concepts = { ...((typeof raw.concepts === "object" && raw.concepts !== null ? raw.concepts : {}) as Record<string, string>) };
  for (const p of proposals.filter((x) => x.ticked)) {
    if (!NAME.test(p.name)) result.rejected.push({ name: p.name, reason: "a concept name is one lowercase word or kebab-case" });
    else if (roles.has(p.name)) result.rejected.push({ name: p.name, reason: "a base role cannot be redefined" });
    else if (p.detail.length < 8) result.rejected.push({ name: p.name, reason: "criteria are missing" });
    else {
      concepts[p.name] = p.detail;
      result.accepted.push({ name: p.name, detail: p.detail });
    }
  }
  if (result.accepted.length > 0) {
    raw.concepts = concepts;
    mkdirSync(root, { recursive: true });
    writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
  }
  return result;
}
