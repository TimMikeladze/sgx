/**
 * A brief becomes a task graph.
 *
 * This is the one stage of a build that no amount of graph knowledge replaces: what to build is
 * not in the repository yet. So it is a model's, through jev's spine, answering a schema — and
 * everything *around* it is checked here rather than trusted. An id that repeats, a dependency
 * that names nothing, a cycle, a kind that is not a kind: the plan is rejected, not repaired.
 *
 * The planner is given what sgx knows so it plans against the repository rather than in general:
 * the stacks in use, the packed context for the brief, and the files the graph already holds.
 */
import type { JSONValue } from "jevlang";
import { packContext } from "../context/pack.ts";
import type { Graph } from "../db/graph.ts";
import { runStructured } from "./agent.ts";
import { stackOf } from "./facts.ts";
import type { AgentTarget, TaskKind, TaskSpec } from "./types.ts";

/** Estimated tokens of repository context the planner is given. */
export const PLAN_BUDGET = 2500;
export const MAX_TASKS = 24;

const KINDS: TaskKind[] = ["code", "test", "docs", "setup", "feature"];

/** A plan that cannot be run is a setup error worth naming, never a plan half-run. */
export class PlanError extends Error {}

export const PLAN_SCHEMA = {
  type: "object",
  properties: {
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          kind: { type: "string", enum: KINDS },
          brief: { type: "string" },
          target: { type: "string" },
          files: { type: "array", items: { type: "string" } },
          deps: { type: "array", items: { type: "string" } },
          acceptance: { type: "string" },
        },
        required: ["id", "title", "kind", "brief"],
        additionalProperties: false,
      },
    },
  },
  required: ["tasks"],
  additionalProperties: false,
} as const;

const SYSTEM = [
  "You are planning a piece of software work as a graph of tasks another agent will carry out one at a time, each in its own worktree, each ending in one commit.",
  "Every task must be independently verifiable: name the files it owns, and say in `acceptance` what must be true when it is done.",
  "Order the work with `deps`. Two tasks that would edit the same file must depend on one another rather than run side by side.",
  "Prefer few, substantial tasks over many small ones. Do not plan work the brief did not ask for, and do not plan anything that deploys, publishes or spends money.",
  "Use `target` only for a symbol that already exists in this repository; use `files` for work that creates or replaces them.",
].join(" ");

/** Check a planner's answer into tasks that can actually be scheduled. */
export function validatePlan(raw: unknown): TaskSpec[] {
  const tasks = (raw as { tasks?: unknown })?.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) throw new PlanError("the planner returned no tasks");
  if (tasks.length > MAX_TASKS) throw new PlanError(`the planner returned ${tasks.length} tasks; at most ${MAX_TASKS} are run at once`);
  const out: TaskSpec[] = [];
  const ids = new Set<string>();
  for (const [i, entry] of tasks.entries()) {
    const t = entry as Record<string, unknown>;
    const id = typeof t.id === "string" ? t.id.trim() : "";
    if (!id) throw new PlanError(`tasks[${i}] has no id`);
    if (ids.has(id)) throw new PlanError(`two tasks share the id '${id}'`);
    ids.add(id);
    if (typeof t.kind !== "string" || !KINDS.includes(t.kind as TaskKind)) throw new PlanError(`task '${id}' has kind '${String(t.kind)}'; it must be one of ${KINDS.join(", ")}`);
    if (typeof t.brief !== "string" || !t.brief.trim()) throw new PlanError(`task '${id}' has no brief`);
    const spec: TaskSpec = {
      id,
      title: typeof t.title === "string" && t.title.trim() ? t.title.trim() : id,
      kind: t.kind as TaskKind,
      brief: t.brief.trim(),
    };
    if (typeof t.target === "string" && t.target.trim()) spec.target = t.target.trim();
    if (Array.isArray(t.files)) spec.files = t.files.filter((f): f is string => typeof f === "string" && Boolean(f.trim())).map((f) => f.trim());
    if (Array.isArray(t.deps)) spec.deps = t.deps.filter((d): d is string => typeof d === "string");
    if (typeof t.acceptance === "string" && t.acceptance.trim()) spec.acceptance = t.acceptance.trim();
    if (!spec.target && !spec.files?.length) throw new PlanError(`task '${id}' names neither a target symbol nor the files it owns`);
    out.push(spec);
  }
  for (const task of out) {
    for (const dep of task.deps ?? []) if (!ids.has(dep)) throw new PlanError(`task '${task.id}' depends on '${dep}', which is not in the plan`);
  }
  assertAcyclic(out);
  return out;
}

/** Depth-first, three-colour: a plan with a cycle would deadlock the scheduler. */
export function assertAcyclic(tasks: TaskSpec[]): void {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map<string, 0 | 1 | 2>();
  const walk = (id: string, trail: string[]): void => {
    const seen = state.get(id);
    if (seen === 2) return;
    if (seen === 1) throw new PlanError(`the plan has a cycle: ${[...trail, id].join(" → ")}`);
    state.set(id, 1);
    for (const dep of byId.get(id)?.deps ?? []) walk(dep, [...trail, id]);
    state.set(id, 2);
  };
  for (const task of tasks) walk(task.id, []);
}

/** Dependencies first. Ties keep the plan's own order, which is the planner's intent. */
export function topoOrder(tasks: TaskSpec[]): TaskSpec[] {
  assertAcyclic(tasks);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out: TaskSpec[] = [];
  const done = new Set<string>();
  const visit = (task: TaskSpec) => {
    if (done.has(task.id)) return;
    done.add(task.id);
    for (const dep of task.deps ?? []) {
      const next = byId.get(dep);
      if (next) visit(next);
    }
    out.push(task);
  };
  for (const task of tasks) visit(task);
  return out;
}

export interface PlanOptions {
  target?: AgentTarget;
  budget?: number;
  /** Replace the planner, for tests and for replaying a plan. */
  plan?: (prompt: string) => Promise<JSONValue>;
}

export interface PlanResult {
  tasks: TaskSpec[];
  prompt: string;
  provider: string | null;
  model: string | null;
  cost: JSONValue | null;
}

/** The planner's prompt: the brief, the stack, and what the graph says the brief is near. */
export function planPrompt(graph: Graph, brief: string, budget = PLAN_BUDGET): string {
  const stack = stackOf(graph);
  const packed = packContext(graph, brief, { budget, code: true });
  return [
    "## The brief",
    brief,
    "",
    ...(stack.length ? ["## The stack this repository already uses", stack.join(", "), ""] : []),
    "## What the repository holds near this work",
    packed.text,
    "",
    "Plan the tasks. Every task is one commit, verified by the repository's own checks.",
  ].join("\n");
}

/** Ask the planner, then check what it answered. */
export async function planTasks(graph: Graph, brief: string, opts: PlanOptions = {}): Promise<PlanResult> {
  const prompt = planPrompt(graph, brief, opts.budget);
  if (opts.plan) {
    const raw = await opts.plan(prompt);
    return { tasks: validatePlan(raw), prompt, provider: "injected", model: null, cost: null };
  }
  const result = await runStructured({
    role: "plan",
    prompt,
    schema: PLAN_SCHEMA as unknown as JSONValue,
    system: SYSTEM,
    ...(opts.target ? { target: opts.target } : {}),
  });
  return { tasks: validatePlan(result.output), prompt, provider: result.provider, model: result.model, cost: result.cost };
}
