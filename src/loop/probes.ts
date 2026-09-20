/**
 * Probes: the experiments a hunt can run.
 *
 * The graph's `tests` edges are file-level — one test file covers everything it imports — and a
 * probe that covers the whole candidate set teaches nothing. Test cases are not symbols, so the
 * case boundaries are read from the file's text and the candidates are attributed to a case by the
 * `refs` the indexer already recorded, which carry a line.
 *
 * A file-level probe survives only for candidates no case claims.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import type { Probe } from "./bisect.ts";
import type { Candidate } from "./facts.ts";

/** One test case, and the lines it owns. */
export interface TestCase {
  name: string;
  startLine: number;
  /** Up to the next case, or the end of the file. */
  endLine: number;
}

/** A case probe is cheaper than running the whole file, and only ties are broken on cost. */
export const CASE_COST = 1;
export const FILE_COST = 3;

/**
 * How a test case announces itself, per language. Each pattern captures the case's name.
 * `test`/`it` with any modifier (`.only`, `.each`, `.skip`) count; a `describe` does not, because a
 * probe has to be something a runner can select on its own.
 */
const CASE_PATTERNS: { when: RegExp; pattern: RegExp }[] = [
  { when: /\.(?:ts|tsx|js|jsx|mjs|cjs)$/, pattern: /^\s*(?:test|it|bench)(?:\.[\w.]+)?\s*(?:\([^)]*\)\s*)?(?:<[^>]*>)?\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/ },
  { when: /\.py$/, pattern: /^\s*(?:async\s+)?def\s+(test_\w+)\s*\(/ },
  { when: /\.go$/, pattern: /^func\s+(Test\w+)\s*\(/ },
  { when: /\.rs$/, pattern: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+(test_\w+|\w+_test)\s*\(/ },
];

/** The test cases in one file's text, in source order. */
export function testCases(text: string, path: string): TestCase[] {
  const rule = CASE_PATTERNS.find((r) => r.when.test(path));
  if (!rule) return [];
  const lines = text.split("\n");
  const found: { name: string; startLine: number }[] = [];
  for (const [i, line] of lines.entries()) {
    const m = rule.pattern.exec(line);
    // The JS pattern captures the quote first, the others capture the name first.
    const name = m ? (m[2] ?? m[1]) : undefined;
    if (name) found.push({ name, startLine: i + 1 });
  }
  return found.map((c, i) => ({
    ...c,
    // Everything up to the next case belongs to this one. A helper defined between two cases is
    // attributed to the earlier one, which over-covers rather than under-covers.
    endLine: (found[i + 1]?.startLine ?? lines.length + 1) - 1,
  }));
}

/** Every `refs` row in a file, with the line it sits on. */
export function refsIn(graph: Graph, path: string): { name: string; line: number }[] {
  return graph
    .stmt<{ name: string; line: number }, [string]>(
      "SELECT r.name AS name, r.line AS line FROM refs r JOIN files f ON f.id = r.file_id WHERE f.path = ? AND r.kind <> 'import'",
    )
    .all(path);
}

/** Candidate handles by every name they could be referenced under. */
function nameIndex(candidates: readonly Candidate[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const put = (name: string, handle: string) => {
    if (!name) return;
    const list = out.get(name) ?? out.set(name, []).get(name)!;
    if (!list.includes(handle)) list.push(handle);
  };
  for (const c of candidates) {
    put(c.qualname, c.handle);
    // `SessionStore.set` is referenced as `set`.
    const last = c.qualname.split(".").at(-1);
    if (last) put(last, c.handle);
  }
  return out;
}

/**
 * Probes for one test file: one per case that names a candidate, plus the whole file when some
 * candidate it covers belongs to no case.
 */
export function probesForFile(
  path: string,
  text: string,
  refs: readonly { name: string; line: number }[],
  fileCovers: readonly string[],
  candidates: readonly Candidate[],
): Probe[] {
  const names = nameIndex(candidates);
  const cases = testCases(text, path);
  const out: Probe[] = [];
  const claimed = new Set<string>();
  for (const c of cases) {
    const covers = new Set<string>();
    for (const ref of refs) {
      if (ref.line < c.startLine || ref.line > c.endLine) continue;
      for (const handle of names.get(ref.name) ?? []) if (fileCovers.includes(handle)) covers.add(handle);
    }
    if (covers.size === 0) continue;
    for (const h of covers) claimed.add(h);
    out.push({ id: `${path}::${c.name}`, kind: "test", file: path, test: c.name, covers: [...covers].sort(), cost: CASE_COST });
  }
  const unclaimed = fileCovers.filter((h) => !claimed.has(h));
  // The file itself is still a probe when some candidate it covers belongs to no case — and when
  // the file has no cases this module can read at all.
  if (unclaimed.length > 0) out.push({ id: path, kind: "test", file: path, covers: [...fileCovers], cost: FILE_COST });
  return out;
}

/** Every probe available for these candidates, case-level where the test files allow it. */
export async function buildProbes(root: string, graph: Graph, candidates: readonly Candidate[], cases = true): Promise<Probe[]> {
  const byFile = new Map<string, string[]>();
  for (const c of candidates) {
    for (const path of c.tests) (byFile.get(path) ?? byFile.set(path, []).get(path)!).push(c.handle);
  }
  const out: Probe[] = [];
  for (const [path, covers] of byFile) {
    let text = "";
    if (cases) {
      try {
        text = await readFile(join(root, path), "utf8");
      } catch {
        // A test file that is not there is still a probe the runner can try; it just has no cases.
      }
    }
    if (!text) {
      out.push({ id: path, kind: "test", file: path, covers: [...covers].sort(), cost: FILE_COST });
      continue;
    }
    out.push(...probesForFile(path, text, refsIn(graph, path), covers, candidates));
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
