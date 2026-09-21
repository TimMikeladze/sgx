/**
 * `sgx loop tasks`: N tasks, a worktree each, one commit per accepted task.
 *
 * The question a multi-task harness has to answer is which tasks may run at the same time, and
 * `jev-ship` asks a model. sgx does not have to: two tasks conflict when they would touch the same
 * files, and the graph already knows which files a change reaches — `impact()` for what depends on
 * the target, `cochangeOf()` for what history says changes with it. The intersection of those
 * footprints is the overlap test, and it is a fact rather than a judgement.
 *
 * Tasks whose footprints are disjoint run in parallel, capped at the provider's own `maxParallel`.
 * Tasks that overlap run in sequence, each worktree cut from the branch of the one before it, so
 * the second builds on the first instead of conflicting with it at merge time.
 */
import { impact, cochangeOf } from "../analysis/impact.ts";
import type { Graph } from "../db/graph.ts";
import { SessionLedger } from "../watch/ledger.ts";
import { fix, locateTarget, type FixOptions, type FixResult } from "./fix.ts";
import { judgeAvailable, typesafeAsker, type Asker } from "./jev.ts";

/** Workers at once when no provider says otherwise. fx's own cap is 2, and it is the lowest. */
export const DEFAULT_PARALLEL = 2;

export interface Task {
  /** What to fix, the way you would say it to a person. */
  symptom: string;
  /** Skip the hunt for this one: a handle, `path#name` or a unique bare name. */
  target?: string;
}

/** One task, located and placed in the schedule. */
export interface TaskPlan {
  index: number;
  task: Task;
  target: { handle: string; qualname: string; path: string; line: number } | null;
  /**
   * The files this task's change would reach: its own, its callers', and the ones history says
   * change with them. Two tasks overlap exactly when these intersect.
   */
  footprint: string[];
  /** Indexes of the tasks this one shares a file with. */
  overlaps: number[];
  /** Tasks in one group run in sequence; different groups run at the same time. */
  group: number;
  /** Why it was not planned, when it could not be located. */
  reason: string | null;
}

export interface TasksResult {
  plan: TaskPlan[];
  /** Task indexes per group, in the order they will run. */
  groups: number[][];
  results: (FixResult | null)[];
  maxParallel: number;
  accepted: number;
  branches: string[];
  requests: number;
}

export type TaskOptions = Omit<FixOptions, "target" | "base"> & {
  /** Workers at once. Default `DEFAULT_PARALLEL`. */
  maxParallel?: number;
  /** Plan and report the schedule; call no worker. */
  planOnly?: boolean;
};

/** `<ref> :: <symptom>`, or just a symptom. One task per non-empty, non-comment line. */
export function parseTasks(text: string): Task[] {
  const out: Task[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const split = line.indexOf("::");
    if (split > 0) {
      const target = line.slice(0, split).trim();
      const symptom = line.slice(split + 2).trim();
      out.push({ symptom: symptom || target, ...(target ? { target } : {}) });
    } else out.push({ symptom: line });
  }
  return out;
}

/**
 * The files a change to `target` would actually touch: its own, the tests that cover it, and —
 * this is the proposal's `impact() ∩ cochangeOf()` — the dependants that history says change *with*
 * it. The intersection is the point. `impact()` alone is far too wide in a cohesive repository: at
 * depth 3 it reaches most of the module, and every pair of tasks would then be declared a conflict.
 * A caller that has never once been edited in the same commit as the target is not a conflict risk;
 * one that always is, is exactly the file two workers would collide in.
 */
export function footprintOf(graph: Graph, target: { id: number; path: string }): string[] {
  const blast = impact(graph, [{ id: target.id } as never]);
  const downstream = new Set(blast.callers.map((c) => c.path));
  const moves = new Set(cochangeOf(graph, [target.path]).map((c) => c.path));
  const files = new Set<string>([target.path, ...blast.tests]);
  for (const path of downstream) if (moves.has(path)) files.add(path);
  return [...files].sort();
}

/** Connected components over "shares a file with": the sets that must be serialized. */
export function groupsOf(footprints: string[][]): { overlaps: number[][]; groups: number[][] } {
  const n = footprints.length;
  const sets = footprints.map((f) => new Set(f));
  const overlaps: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if ([...sets[i]!].some((p) => sets[j]!.has(p))) {
        overlaps[i]!.push(j);
        overlaps[j]!.push(i);
      }
    }
  }
  // Transitively closed on purpose: A–B and B–C means all three are serialized, because the
  // schedule is decided before any of them has run and B's branch is the base for both.
  const group = new Array<number>(n).fill(-1);
  const groups: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (group[i]! >= 0) continue;
    const id = groups.length;
    const members: number[] = [];
    const stack = [i];
    while (stack.length) {
      const k = stack.pop()!;
      if (group[k]! >= 0) continue;
      group[k] = id;
      members.push(k);
      for (const m of overlaps[k]!) if (group[m]! < 0) stack.push(m);
    }
    groups.push(members.sort((a, b) => a - b));
  }
  return { overlaps, groups };
}

/** Locate every task, decide what may run beside what, then run the groups. */
export async function runTasks(graph: Graph, root: string, tasks: Task[], opts: TaskOptions = {}): Promise<TasksResult> {
  const asker: Asker | null = opts.asker === undefined ? (judgeAvailable() ? typesafeAsker() : null) : opts.asker;
  const maxParallel = Math.max(1, opts.maxParallel ?? DEFAULT_PARALLEL);
  // One ledger across every task: two workers on one repository never pay twice for one body.
  const ledger = opts.ledger ?? new SessionLedger(graph);
  let requests = 0;

  const located = [];
  for (const [index, task] of tasks.entries()) {
    const l = await locateTarget(graph, root, task.symptom, { ...(task.target ? { target: task.target } : {}), asker });
    requests += l.requests;
    located.push({ index, task, found: l.target, reason: l.reason });
  }
  const footprints = located.map((l) => (l.found ? footprintOf(graph, l.found) : []));
  const { overlaps, groups: rawGroups } = groupsOf(footprints);
  const plan: TaskPlan[] = located.map((l, i) => ({
    index: i,
    task: l.task,
    target: l.found ? { handle: l.found.handle, qualname: l.found.qualname, path: l.found.path, line: l.found.line } : null,
    footprint: footprints[i]!,
    overlaps: overlaps[i]!,
    group: rawGroups.findIndex((g) => g.includes(i)),
    reason: l.reason,
  }));
  // A task that could not be located runs nothing, so it is not scheduled with anything either.
  const groups = rawGroups.map((g) => g.filter((i) => plan[i]!.target)).filter((g) => g.length > 0);

  const results: (FixResult | null)[] = tasks.map(() => null);
  if (opts.planOnly) {
    return { plan, groups, results, maxParallel, accepted: 0, branches: [], requests };
  }

  const { maxParallel: _p, planOnly: _o, ...fixOpts } = opts;
  const runGroup = async (members: number[]) => {
    // Within a group each worktree is cut from the branch before it, so the work stacks.
    let base: string | undefined;
    for (const i of members) {
      const result = await fix(graph, root, plan[i]!.task.symptom, {
        ...fixOpts,
        asker,
        ledger,
        target: plan[i]!.target!.handle,
        ...(base ? { base } : {}),
      });
      results[i] = result;
      requests += result.requests;
      if (result.branch && result.decision.target === "accept") base = result.branch;
    }
  };

  const queue = [...groups];
  const workers = Array.from({ length: Math.min(maxParallel, queue.length) }, async () => {
    for (let g = queue.shift(); g; g = queue.shift()) await runGroup(g);
  });
  await Promise.all(workers);

  const accepted = results.filter((r) => r?.decision.target === "accept").length;
  const branches = results.flatMap((r) => (r?.branch ? [r.branch] : []));
  return { plan, groups, results, maxParallel, accepted, branches, requests };
}
