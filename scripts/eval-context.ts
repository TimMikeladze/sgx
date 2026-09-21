/**
 * Context packer eval (`bun run eval:context`): indexes a repository and runs the cases of
 * test/eval/context-cases.json through packContext. A case is a task text, a budget, the symbols that must
 * appear (each with the minimum level) and optionally symbols that must not reach a level.
 *
 *   bun run eval:context                  every case, on this repository ("self") and on test/fixtures/mini ("mini")
 *   bun run eval:context --repo mini      only cases of one repo
 *   bun run eval:context --case <id>      one case, with the packed text
 *   bun run eval:context --json           machine-readable
 *   bun run eval:context --min-recall 0.8 exit 1 below that overall recall
 *   bun run eval:context --no-semantic    skip the recorded semantic layer, to measure what it adds
 *   bun run eval:context --summaries      prepend the narrator's stored summaries at the same budget (B1 gate)
 *
 * Recall counts an expected symbol as found when it is packed at or above its level, or when an ancestor
 * carries it (a method inside its class's L3 source, or inside its class's L2 outline for L0-L2).
 */
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph, SGX_DIR, type Graph } from "../src/db/graph.ts";
import { packContext, type ContextResult } from "../src/context/pack.ts";
import { indexRepo } from "../src/index/indexer.ts";
import { fixtureWithHistory } from "../test/helpers/repo.ts";
import { enrich } from "../src/semantic/enrich.ts";

interface Expect {
  /** Qualname (`Resolver.resolveImport`, `login`). */
  symbol: string;
  /** Path (or path suffix) that disambiguates a qualname defined in several files. */
  path?: string;
  /** Minimum level: 0 (name line) .. 3 (source). */
  level: 0 | 1 | 2 | 3;
}
interface Avoid {
  symbol: string;
  path?: string;
  /** The symbol must not be packed at this level or above. */
  level: 0 | 1 | 2 | 3;
}
interface Case {
  id: string;
  repo: "self" | "mini";
  task: string;
  budget: number;
  expect: Expect[];
  avoid?: Avoid[];
}

interface CaseResult {
  id: string;
  repo: string;
  budget: number;
  found: number;
  total: number;
  missed: string[];
  violations: string[];
  tokens: number;
  symbols: number;
  /** Symbols packed at L0, L1, L2, L3. */
  levels: [number, number, number, number];
  text: string;
}

const ROOT = join(import.meta.dir, "..");

interface SymRow {
  id: number;
  handle: string;
  path: string;
  parent_id: number | null;
  file_id: number;
  start_byte: number;
  end_byte: number;
}

function candidates(graph: Graph, symbol: string, path: string | undefined): SymRow[] {
  return graph
    .db.query<SymRow, [string]>("SELECT s.id, s.handle, f.path, s.parent_id, s.file_id, s.start_byte, s.end_byte FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.qualname = ? ORDER BY f.path")
    .all(symbol)
    .filter((r) => !path || r.path === path || r.path.endsWith(`/${path}`));
}

/** The level a symbol is shown at: its own line, or the block of an ancestor that contains it. */
function shownLevel(graph: Graph, byHandle: Map<string, number>, row: SymRow): number {
  let best = byHandle.get(row.handle) ?? -1;
  const parentOf = graph.stmt<SymRow, [number]>("SELECT s.id, s.handle, f.path, s.parent_id, s.file_id, s.start_byte, s.end_byte FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?");
  for (let p = row.parent_id !== null ? parentOf.get(row.parent_id) : undefined; p; p = p.parent_id !== null ? parentOf.get(p.parent_id) : undefined) {
    const lv = byHandle.get(p.handle);
    if (lv === 3 && p.file_id === row.file_id && p.start_byte <= row.start_byte && row.end_byte <= p.end_byte) best = Math.max(best, 3);
    else if (lv === 2) best = Math.max(best, 2);
  }
  return best;
}

function runCase(graph: Graph, c: Case): CaseResult {
  const r: ContextResult = packContext(graph, c.task, { budget: c.budget, semantic: !noSemantic, summaries: withSummaries });
  const byHandle = new Map(r.symbols.map((s) => [s.handle, s.level as number]));
  const missed: string[] = [];
  let found = 0;
  for (const e of c.expect) {
    const rows = candidates(graph, e.symbol, e.path);
    const best = Math.max(-1, ...rows.map((row) => shownLevel(graph, byHandle, row)));
    if (best >= e.level) found++;
    else missed.push(`${e.symbol} wanted L${e.level}, ${best < 0 ? "not packed" : `got L${best}`}${rows.length === 0 ? " (no such symbol)" : ""}`);
  }
  const violations: string[] = [];
  for (const a of c.avoid ?? []) {
    for (const row of candidates(graph, a.symbol, a.path)) {
      const own = byHandle.get(row.handle) ?? -1;
      if (own >= a.level) violations.push(`${a.symbol} packed at L${own} (must stay below L${a.level})`);
    }
  }
  const levels: [number, number, number, number] = [0, 0, 0, 0];
  for (const s of r.symbols) levels[s.level]!++;
  return { id: c.id, repo: c.repo, budget: c.budget, found, total: c.expect.length, missed, violations, tokens: r.tokens, symbols: r.symbols.length, levels, text: r.text };
}

const args = process.argv.slice(2);
/** Measure the packer without the semantic layer, to show what concept seeds are worth. */
const noSemantic = args.includes("--no-semantic");
/** Generated summaries in the pack, paid for from the same budget: the narrator's value gate. */
const withSummaries = args.includes("--summaries");
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const only = flag("--repo");
const onlyCase = flag("--case");
const minRecall = flag("--min-recall");
const asJson = args.includes("--json");

const cases = ((await Bun.file(join(import.meta.dir, "..", "test", "eval", "context-cases.json")).json()) as { cases: Case[] }).cases.filter(
  (c) => (!only || c.repo === only) && (!onlyCase || c.id === onlyCase),
);
if (cases.length === 0) {
  console.error("eval:context: no cases match");
  process.exit(2);
}

const results: CaseResult[] = [];
const cleanups: (() => Promise<void>)[] = [];
for (const repo of ["self", "mini"] as const) {
  const mine = cases.filter((c) => c.repo === repo);
  if (mine.length === 0) continue;
  let graph: Graph;
  if (repo === "self") {
    graph = openGraph(ROOT);
  } else {
    const temp = await fixtureWithHistory();
    cleanups.push(temp.cleanup);
    graph = openGraph(temp.root); // creates .sgx/
    // Recorded judgements, so the eval measures the semantic layer without a key or a network.
    if (!noSemantic) copyFileSync(join(ROOT, "test", "fixtures", "semantic", "mini.json"), join(temp.root, SGX_DIR, "semantic.json"));
  }
  await indexRepo(graph);
  if (repo === "mini" && !noSemantic) await enrich(graph, { now: 1_700_000_000_000 });
  for (const c of mine) results.push(runCase(graph, c));
  graph.close();
}
for (const cleanup of cleanups) await cleanup();

const sum = (f: (r: CaseResult) => number) => results.reduce((n, r) => n + f(r), 0);
const found = sum((r) => r.found);
const total = sum((r) => r.total);
const violations = sum((r) => r.violations.length);
const overall = {
  cases: results.length,
  found,
  total,
  recall: total ? found / total : 1,
  fullyCovered: results.filter((r) => r.found === r.total).length,
  violations,
  meanTokens: Math.round(sum((r) => r.tokens) / results.length),
  meanSymbols: Math.round((sum((r) => r.symbols) / results.length) * 10) / 10,
};

if (asJson) {
  console.log(JSON.stringify({ overall, cases: results.map(({ text: _text, ...r }) => r) }, null, 2));
} else {
  const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "-").padStart(4);
  console.log("case                                   repo  recall      tokens (est.)  symbols  L0/L1/L2/L3");
  for (const r of results) {
    console.log(
      `${r.id.padEnd(38)} ${r.repo.padEnd(5)} ${`${r.found}/${r.total}`.padStart(3)} ${pct(r.found, r.total)}   ${`~${r.tokens}/${r.budget}`.padStart(11)}  ${String(r.symbols).padStart(7)}  ${r.levels.join("/")}`,
    );
    for (const m of r.missed) console.log(`    miss: ${m}`);
    for (const v of r.violations) console.log(`    avoid: ${v}`);
    if (onlyCase) console.log(`\n${r.text}`);
  }
  console.log(
    `\noverall: recall ${found}/${total} (${pct(found, total).trim()}) · ${overall.fullyCovered}/${overall.cases} cases fully covered · ${violations} avoid violations · mean ~${overall.meanTokens} tok (estimate) · mean ${overall.meanSymbols} symbols packed`,
  );
}
if (minRecall !== undefined && overall.recall < Number(minRecall)) process.exit(1);
