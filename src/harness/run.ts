/**
 * A run: many tasks, one branch, no person in the middle.
 *
 * Three things make this more than a loop over `runTask`:
 *
 * 1. **The schedule is a fact.** Two tasks may run at the same time when their footprints are
 *    disjoint — declared files, the target's file, its tests, and `impact() ∩ cochangeOf()`. A
 *    dependency serializes them too. `jev-ship` asks a model whether two tasks overlap; sgx does
 *    not have to.
 * 2. **Work accumulates.** Each accepted task's commit fast-forwards the run branch, and the next
 *    task's worktree is cut from it — so task four sees tasks one to three. The repository's own
 *    working tree and `main` are never written.
 * 3. **It survives being stopped.** `state.json` is written after every task, so `--resume` picks
 *    up with the accepted ones skipped, and jev's claims mean an interrupted attempt is not paid
 *    for twice.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { JSONValue } from "jevlang";
import type { Graph } from "../db/graph.ts";
import { git, gitOk } from "../git/git.ts";
import { judgeAvailable, typesafeAsker, type Asker } from "../loop/jev.ts";
import type { ProbeCommands } from "../loop/runner.ts";
import type { Tier, WorkResult } from "../loop/worker.ts";
import { SessionLedger } from "../watch/ledger.ts";
import { footprintOf } from "./facts.ts";
import { makeAsk, runTask, type EngineOptions, type TaskResult } from "./engine.ts";
import { locateTarget, type Located } from "./locate.ts";
import { appendInbox } from "./owner.ts";
import { planTasks, topoOrder, type PlanOptions } from "./plan.ts";
import { targetOf } from "./target.ts";
import { loadPlugins, pluginStore, type Loaded, type RunContext } from "./plugin.ts";
import "./presets.ts";
import type { HarnessConfig, TaskRun, TaskSpec } from "./types.ts";

import { RUN_DIR } from "./live.ts";

export { RUN_DIR };

export const runDir = (root: string, runId: string): string => join(root, RUN_DIR, runId);
export const statePath = (root: string, runId: string): string => join(runDir(root, runId), "state.json");
export const logPath = (root: string, runId: string): string => join(runDir(root, runId), "log.jsonl");

/** One task, placed: what it would touch, and what it may not run beside. */
export interface TaskPlan {
  id: string;
  task: TaskSpec;
  target: { handle: string; qualname: string; path: string; line: number } | null;
  footprint: string[];
  /** Task ids this one shares a file with, or depends on. Both serialize. */
  blockedBy: string[];
  reason: string | null;
}

export interface RunState {
  runId: string;
  brief: string;
  branch: string;
  base: string;
  created: number;
  updated: number;
  tasks: TaskSpec[];
  runs: Record<string, TaskRun>;
  /** Commits on the run branch, in the order they landed. */
  commits: string[];
  requests: number;
  done: boolean;
}

export interface RunResult {
  runId: string;
  branch: string;
  plan: TaskPlan[];
  results: Record<string, TaskResult>;
  state: RunState;
  accepted: number;
  waiting: number;
  failed: number;
  requests: number;
  /** What each plugin's `report` hook had to say, in the order they loaded. */
  reports: { plugin: string; text: string }[];
}

export interface RunOptions {
  config: HarnessConfig;
  /** The tasks to run. Without them, the brief is planned first. */
  tasks?: TaskSpec[];
  asker?: Asker | null;
  /** Plan and schedule; call no worker. */
  planOnly?: boolean;
  dryRun?: boolean;
  memoryJournal?: boolean;
  commands?: ProbeCommands | null;
  work?: (brief: string, directory: string, tier: Tier, attempt: number) => Promise<WorkResult>;
  verify?: EngineOptions["verify"];
  provider?: string;
  model?: string;
  budgetUsd?: number;
  plan?: PlanOptions["plan"];
  /** Continue a run that was interrupted or that is waiting on answers. */
  resume?: string;
  /** Where the run branch starts. `HEAD` by default. */
  base?: string;
  /** For tests and for a fixed name. */
  runId?: string;
  /** Files the run is pointed at, for plugins that work from a scope rather than a brief. */
  files?: string[];
  /** Plugins already loaded by the caller; otherwise the config's are loaded here. */
  plugins?: Loaded;
  log?: (event: string, data: Record<string, JSONValue>) => void;
}

const newRunId = (): string => `${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 7)}`;

export function readState(root: string, runId: string): RunState | null {
  const file = statePath(root, runId);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as RunState;
  } catch {
    return null;
  }
}

export function writeState(root: string, state: RunState): void {
  const file = statePath(root, state.runId);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ ...state, updated: Date.now() }, null, 2)}\n`);
  } catch {
    // A run that cannot write its state still runs; it just cannot be resumed.
  }
}

/** Every run this repository has on disk, newest first. */
export function listRuns(root: string): RunState[] {
  const dir = join(root, RUN_DIR);
  if (!existsSync(dir)) return [];
  const out: RunState[] = [];
  for (const entry of new Bun.Glob("*/state.json").scanSync({ cwd: dir })) {
    try {
      out.push(JSON.parse(readFileSync(join(dir, entry), "utf8")) as RunState);
    } catch {
      // A half-written state file is a lost run, not a broken listing.
    }
  }
  return out.sort((a, b) => b.updated - a.updated);
}

/**
 * Locate every task, then say what may not run beside what. Overlap is file-level on purpose: two
 * tasks in one file are serialized even when they touch different functions, because a worker may
 * reformat around what it edits.
 */
export async function planSchedule(graph: Graph, root: string, tasks: TaskSpec[], asker: Asker | null): Promise<{ plan: TaskPlan[]; located: Map<string, Located>; requests: number }> {
  const plan: TaskPlan[] = [];
  const located = new Map<string, Located>();
  let requests = 0;
  for (const task of tasks) {
    // A task that declared its files needs no hunt: the work may not exist yet.
    const found = task.target || !task.files?.length
      ? await locateTarget(graph, root, task.brief, { ...(task.target ? { target: task.target } : {}), asker })
      : { target: null, hunt: null, requests: 0, reason: null };
    requests += found.requests;
    located.set(task.id, found);
    plan.push({
      id: task.id,
      task,
      target: found.target ? { handle: found.target.handle, qualname: found.target.qualname, path: found.target.path, line: found.target.line } : null,
      footprint: footprintOf(graph, found.target, task.files ?? []),
      blockedBy: [...(task.deps ?? [])],
      reason: found.target || task.files?.length ? null : found.reason,
    });
  }
  const byId = new Map(plan.map((p) => [p.id, p]));
  for (const a of plan) {
    for (const b of plan) {
      if (a.id === b.id) continue;
      const shares = a.footprint.some((f) => b.footprint.includes(f));
      // Order the pair by the plan's own order, so the earlier task runs first and the later one
      // is cut from its branch rather than conflicting with it.
      if (shares && plan.indexOf(a) > plan.indexOf(b) && !a.blockedBy.includes(b.id)) a.blockedBy.push(b.id);
    }
    a.blockedBy = a.blockedBy.filter((id) => byId.has(id));
  }
  return { plan, located, requests };
}

/** The author of sgx's own plumbing commits: the empty base and the merges that land accepted work. */
const SGX_IDENTITY = { GIT_AUTHOR_NAME: "sgx", GIT_AUTHOR_EMAIL: "sgx@localhost", GIT_COMMITTER_NAME: "sgx", GIT_COMMITTER_EMAIL: "sgx@localhost" };

/**
 * Land one accepted task on the run branch, one at a time.
 *
 * Two tasks that ran side by side were both cut from the same commit, so the second cannot simply
 * become the branch's head — that would drop the first. `merge-tree` does the merge without a
 * checkout: a clean result becomes a commit on the branch, and a conflicted one leaves the task's
 * own branch alone for a person to look at, because two disjoint footprints that conflict anyway
 * means the footprint was wrong.
 */
export async function land(root: string, branch: string, commit: string): Promise<{ sha: string | null; conflict: boolean }> {
  const head = (await gitOk(root, ["rev-parse", branch]).catch(() => "")).trim();
  const parent = (await gitOk(root, ["rev-parse", `${commit}^`]).catch(() => "")).trim();
  if (!head || parent === head) {
    await git(root, ["branch", "--force", branch, commit]);
    return { sha: commit, conflict: false };
  }
  const merged = await git(root, ["merge-tree", "--write-tree", head, commit]);
  const tree = merged.stdout.split("\n")[0]?.trim() ?? "";
  if (merged.code !== 0 || !tree) return { sha: null, conflict: true };
  const subject = (await gitOk(root, ["log", "-1", "--format=%s", commit]).catch(() => "work")).trim();
  // A merge commit needs an author like any other; a machine with none configured gets sgx's.
  const made = await git(root, ["commit-tree", tree, "-p", head, "-p", commit, "-m", subject], { env: SGX_IDENTITY });
  const sha = made.stdout.trim();
  if (made.code !== 0 || !sha) return { sha: null, conflict: true };
  await git(root, ["branch", "--force", branch, sha]);
  return { sha, conflict: false };
}

/**
 * An empty root commit in this repository: no parent, no files. A greenfield run bases its branch
 * on it, so every task worktree starts empty while the work still lives in this repository's git.
 */
export async function emptyBase(root: string): Promise<string> {
  const tree = (await gitOk(root, ["hash-object", "-t", "tree", "-w", "--stdin"], { stdin: "" })).trim();
  const commit = await git(root, ["commit-tree", tree, "-m", "sgx: empty base"], { env: SGX_IDENTITY });
  if (commit.code !== 0 || !commit.stdout.trim()) throw new Error(`sgx build: could not create an empty base: ${commit.stderr.trim().slice(0, 160)}`);
  return commit.stdout.trim();
}

/** Run a brief, or a list of tasks, to a branch of commits. */
export async function runBuild(graph: Graph, root: string, brief: string, opts: RunOptions): Promise<RunResult> {
  const config = opts.config;
  const asker = opts.asker === undefined ? (judgeAvailable() ? typesafeAsker() : null) : opts.asker;
  const resumed = opts.resume ? readState(root, opts.resume) : null;
  if (opts.resume && !resumed) throw new Error(`sgx build: no run called '${opts.resume}' in ${RUN_DIR}`);
  const runId = resumed?.runId ?? opts.runId ?? newRunId();
  const ledger = new SessionLedger(graph);
  let requests = 0;

  const log = (event: string, data: Record<string, JSONValue>) => {
    opts.log?.(event, data);
    try {
      mkdirSync(dirname(logPath(root, runId)), { recursive: true });
      appendFileSync(logPath(root, runId), `${JSON.stringify({ ts: Date.now(), event, ...data })}\n`);
    } catch {
      // A run that cannot write its log still runs.
    }
  };

  const loaded = opts.plugins ?? (await loadPlugins(root, config.plugins ?? []));
  const hooked = loaded.active ?? loaded.plugins;
  const pluginContext = (name: string): RunContext => ({
    graph,
    root,
    runId,
    brief,
    config,
    files: opts.files ?? [],
    asker,
    // A plugin's policy calls are counted with the run's own.
    ask: makeAsk(asker, {
      get requests() {
        return requests;
      },
      set requests(n: number) {
        requests = n;
      },
    }),
    log,
    store: (dir?: string) => pluginStore(root, runId, name, dir),
  });

  // 1. The tasks: resumed, given, planned by a plugin's planner, or planned by an agent.
  let tasks: TaskSpec[];
  if (resumed) tasks = resumed.tasks;
  else if (opts.tasks?.length) tasks = opts.tasks;
  else if (config.planner) {
    const planner = loaded.planners.get(config.planner);
    if (!planner) throw new Error(`sgx build: no planner called '${config.planner}' (have ${[...loaded.planners.keys()].join(", ") || "none"})`);
    // Every plugin the run named gets its `prepare` before the plan: that is jev-port's SURVEY, and
    // it is what a graph-driven planner reads instead of asking a model what to do.
    for (const plugin of hooked) {
      const prepared = await plugin.prepare?.(pluginContext(plugin.name));
      if (prepared?.tasks?.length) tasks = prepared.tasks;
    }
    tasks = await planner(pluginContext(config.planner));
    log("plan", { tasks: tasks.length, planner: config.planner });
  } else {
    const planned = await planTasks(graph, brief, {
      target: targetOf(config, {
        role: "plan",
        flags: { ...(opts.provider ? { provider: opts.provider } : {}), ...(opts.model ? { model: opts.model } : {}) },
      }),
      ...(opts.plan ? { plan: opts.plan } : {}),
    });
    tasks = planned.tasks;
    log("plan", { tasks: tasks.length, provider: planned.provider, model: planned.model });
  }
  tasks = topoOrder(tasks);

  const scheduled = await planSchedule(graph, root, tasks, asker);
  requests += scheduled.requests;

  // 2. The run branch: where accepted work accumulates. Nothing is written to the checkout.
  //    A greenfield run builds a project rather than changing this one, so it starts from an
  //    empty commit: a worktree cut from `HEAD` would hand the scaffold this repository's own
  //    package.json and nothing it wrote could install or type-check (docs/harness.md).
  const base = resumed?.base ?? opts.base ?? (config.greenfield ? await emptyBase(root) : "HEAD");
  const branch = resumed?.branch ?? `sgx/run-${runId}`;
  const state: RunState = resumed ?? {
    runId,
    brief,
    branch,
    base,
    created: Date.now(),
    updated: Date.now(),
    tasks,
    runs: {},
    commits: [],
    requests: 0,
    done: false,
  };
  const results: Record<string, TaskResult> = {};

  if (opts.planOnly) {
    return { runId, branch, plan: scheduled.plan, results, state, accepted: 0, waiting: 0, failed: 0, requests, reports: [] };
  }

  const head = (await gitOk(root, ["rev-parse", base]).catch(() => "HEAD")).trim();
  // A dry run prepares briefs and commits nothing, so it leaves no branch behind either.
  if (!resumed && !opts.dryRun) {
    const made = await git(root, ["branch", "--force", branch, head]);
    if (made.code !== 0) throw new Error(`sgx build: could not create ${branch}: ${made.stderr.trim().slice(0, 160)}`);
  }
  writeState(root, state);

  // 3. The schedule. A task runs when everything it is blocked by has been accepted; tasks that
  //    block nothing run beside each other, up to the configured limit.
  const byId = new Map(scheduled.plan.map((p) => [p.id, p]));
  const pending = new Set(
    scheduled.plan.filter((p) => state.runs[p.id]?.status !== "accepted" && state.runs[p.id]?.status !== "skipped").map((p) => p.id),
  );
  const accepted = new Set(Object.entries(state.runs).filter(([, r]) => r.status === "accepted").map(([id]) => id));
  const settled = new Set<string>(accepted);
  const running = new Set<string>();
  /** Tasks in flight, by id: one view for the scheduler and for waiting on them. */
  const inFlight = new Map<string, Promise<void>>();
  /** Accepted work joins the run branch through this queue, so two tasks never race for it. */
  let landing: Promise<{ sha: string | null; conflict: boolean }> = Promise.resolve({ sha: null, conflict: false });

  const runOne = async (id: string) => {
    const entry = byId.get(id)!;
    if (entry.reason) {
      state.runs[id] = { id, status: "skipped", attempt: 0, tier: "standard", branch: null, commit: null, reason: entry.reason, checks: [], stages: [], question: null, mutated: false };
      settled.add(id);
      writeState(root, state);
      return;
    }
    const located = scheduled.located.get(id);
    // Written as the task starts, not only when it ends, so a watcher's board moves with the run.
    if (!opts.dryRun) {
      const prior = state.runs[id];
      state.runs[id] = { ...(prior ?? { id, attempt: 1, tier: "standard", branch: null, commit: null, reason: null, checks: [], stages: [], question: null, mutated: false }), status: "running" };
      writeState(root, state);
    }
    const result = await runTask(graph, root, entry.task, {
      config,
      asker,
      ledger,
      runId,
      // Every task is cut from the run branch, so it sees the work already accepted.
      base: opts.dryRun ? base : branch,
      branchPrefix: `sgx/${runId}-`,
      log,
      ...(located?.target ? { located } : {}),
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.memoryJournal ? { memoryJournal: true } : {}),
      ...(opts.commands !== undefined ? { commands: opts.commands } : {}),
      ...(opts.work ? { work: opts.work } : {}),
      ...(opts.verify ? { verify: opts.verify } : {}),
      ...(opts.provider ? { provider: opts.provider } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.budgetUsd ? { budgetUsd: opts.budgetUsd } : {}),
    });
    results[id] = result;
    requests += result.requests;
    state.runs[id] = result.run;
    if (result.run.status === "accepted" && result.run.commit) {
      // One at a time, whatever ran in parallel: `landing` is the queue.
      landing = landing.then(() => land(root, branch, result.run.commit!));
      const landed = await landing;
      if (landed.sha) {
        state.commits.push(landed.sha);
        accepted.add(id);
      } else {
        result.run.status = "failed";
        result.run.reason = `its work conflicts with what was accepted while it ran; it is kept on ${result.run.branch}`;
      }
    }
    if (result.run.status === "waiting") {
      appendInbox(root, runId, { id: `${id}-${Date.now().toString(36)}`, task: id, question: result.run.question ?? "", status: "open", answer: null, reason: result.run.reason });
    }
    settled.add(id);
    state.requests = requests;
    writeState(root, state);
  };

  // Ready means: not settled, not running, and everything blocking it accepted.
  const ready = (): string[] =>
    [...pending].filter((id) => !settled.has(id) && !running.has(id) && (byId.get(id)?.blockedBy ?? []).every((dep) => accepted.has(dep) || state.runs[dep]?.status === "skipped"));

  for (;;) {
    const next = ready().slice(0, Math.max(1, config.parallel) - running.size);
    if (next.length === 0) {
      if (running.size === 0) break;
      // Something is in flight; wait for it before asking again.
      await Promise.race([...running].map((id) => inFlight.get(id)!));
      continue;
    }
    for (const id of next) {
      running.add(id);
      const promise = runOne(id).finally(() => {
        running.delete(id);
        inFlight.delete(id);
      });
      inFlight.set(id, promise);
    }
    await Promise.race([...inFlight.values()]);
  }
  await Promise.all([...inFlight.values()]);

  const statuses = Object.values(state.runs);
  state.done = statuses.every((r) => r.status === "accepted" || r.status === "skipped");
  state.requests = requests;
  writeState(root, state);
  const result: RunResult = {
    runId,
    branch,
    plan: scheduled.plan,
    results,
    state,
    accepted: statuses.filter((r) => r.status === "accepted").length,
    waiting: statuses.filter((r) => r.status === "waiting").length,
    failed: statuses.filter((r) => r.status === "failed").length,
    requests,
    reports: [],
  };
  // The last word is the plugins': jev-port's REPORT is a hook, not a stage, because it is about
  // the run rather than about any one task.
  for (const plugin of hooked) {
    const text = await plugin.report?.(pluginContext(plugin.name), {
      runId, branch, accepted: result.accepted, waiting: result.waiting, failed: result.failed, commits: state.commits, requests,
    });
    if (typeof text === "string" && text.trim()) result.reports.push({ plugin: plugin.name, text: text.trim() });
  }
  return result;
}
