/**
 * What the graph knows about a task before any model is asked anything.
 *
 * This is the reason a harness on sgx is cheaper than one without it. `jev-ship` asks a model how
 * much of the codebase a task touches, whether two tasks might collide, and what covers the code —
 * three questions sgx answers exactly. Everything in `TaskFacts` is arithmetic over the graph, and
 * the policies that consume it are left with the questions no graph can answer.
 */
import { check } from "../analysis/check.ts";
import { cochangeOf, impact, testFilesFor } from "../analysis/impact.ts";
import type { Graph } from "../db/graph.ts";
import { listFlavors } from "../flavors/store.ts";
import { conceptsOfSymbol } from "../semantic/store.ts";
import type { Asker } from "../loop/jev.ts";
import { locateTarget } from "./locate.ts";
import type { TaskFacts, TaskSpec } from "./types.ts";

/** Lines of the target's own source that reach `sgx-route`. */
export const SOURCE_LINES = 40;

/**
 * The files a task would actually touch: what it declared, its target's file, the tests that cover
 * it, and — `docs/fx-harness.md` §5 — the dependants that history says change *with* it.
 * `impact()` alone is far too wide in a cohesive repository; intersected with co-change it names
 * the files two workers would collide in and nothing else.
 */
export function footprintOf(graph: Graph, target: { id: number; path: string } | null, files: string[] = []): string[] {
  const out = new Set<string>(files);
  if (!target) return [...out].sort();
  const blast = impact(graph, [{ id: target.id } as never]);
  const downstream = new Set(blast.callers.map((c) => c.path));
  const moves = new Set(cochangeOf(graph, [target.path]).map((c) => c.path));
  out.add(target.path);
  for (const test of blast.tests) out.add(test);
  for (const path of downstream) if (moves.has(path)) out.add(path);
  return [...out].sort();
}

/** The stacks this repository uses, deduped: the planner's and the worker's orientation. */
export function stackOf(graph: Graph): string[] {
  try {
    const report = listFlavors(graph);
    const labels = report.packages.flatMap((p) => p.flavors.map((f) => (f.version ? `${f.label} ${f.version}` : f.label)));
    return [...new Set(labels)].sort();
  } catch {
    return [];
  }
}

/** The symbol's own lines, for `sgx-route` and the brief's header. */
export async function sourceOf(root: string, path: string, line: number): Promise<string> {
  try {
    const text = await Bun.file(`${root}/${path}`).text();
    return text.split("\n").slice(Math.max(0, line - 1), line + SOURCE_LINES).join("\n").slice(0, 2400);
  } catch {
    return "";
  }
}

export interface FactsOptions {
  asker?: Asker | null;
  /** A target already located — `sgx loop tasks` locates every task before it schedules them. */
  located?: Awaited<ReturnType<typeof locateTarget>>;
}

/** Everything the graph can say about one task. Costs one hunt when the task named no target. */
export async function factsFor(graph: Graph, root: string, task: TaskSpec, opts: FactsOptions = {}): Promise<{ facts: TaskFacts; requests: number; reason: string | null }> {
  // A task that declares files and no target is ordinary work on code that may not exist yet: it
  // is not hunted for, because there is nothing to find.
  const located =
    opts.located ??
    (task.target || !task.files?.length
      ? await locateTarget(graph, root, task.brief, { ...(task.target ? { target: task.target } : {}), ...(opts.asker !== undefined ? { asker: opts.asker } : {}) })
      : { target: null, hunt: null, requests: 0, reason: null });
  const target = located.target;
  const blast = target ? impact(graph, [{ id: target.id } as never]) : null;
  const before = await check(graph, { mode: "diff" });
  const judged = target ? conceptsOfSymbol(graph, target.handle)[0] : undefined;
  const tests = target ? testFilesFor(graph, [target.id]) : declaredTests(graph, task.files ?? []);
  return {
    facts: {
      target,
      footprint: footprintOf(graph, target, task.files ?? []),
      callers: blast?.callerCount ?? 0,
      callerFiles: blast?.callerFiles ?? 0,
      tests,
      drift: target ? before.findings.filter((f) => f.path === target.path).length : before.findings.length,
      risk: judged?.risk ?? -1,
      source: target ? await sourceOf(root, target.path, target.line) : "",
      stack: stackOf(graph),
    },
    requests: located.requests,
    reason: located.reason,
  };
}

/**
 * The tests that cover a task with no symbol: what the graph says covers the files it declared,
 * plus any test file it declared itself. A task that will write both a module and its test then
 * verifies against the test it is about to write, which is what "covered" has to mean for work
 * that does not exist yet.
 */
export function declaredTests(graph: Graph, files: string[]): string[] {
  const out = new Set<string>(files.filter((f) => /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_|_test\.(go|py)$/.test(f)));
  if (files.length === 0) return [...out].sort();
  const ids = graph
    .stmt<{ id: number }, string[]>(
      `SELECT s.id AS id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path IN (${files.map(() => "?").join(",")})`,
    )
    .all(...files)
    .map((r) => r.id);
  if (ids.length > 0) for (const test of testFilesFor(graph, ids)) out.add(test);
  return [...out].sort();
}
