/**
 * The harness's vocabulary (docs/harness.md).
 *
 * `sgx loop`'s `fix()` is one hard-coded sequence over one symbol. Everything here exists so that
 * the same machinery can run *any* task — a defect with a handle, a feature with no code yet, a
 * setup step — through a flow the repository configures rather than one the source decides.
 */
import type { JSONValue } from "jevlang";
import type { Graph } from "../db/graph.ts";
import type { HuntResult } from "../loop/hunt.ts";
import type { Asker } from "../loop/jev.ts";
import type { Tier, WorkResult } from "../loop/worker.ts";
import type { LiveEvent } from "./live.ts";
import type { SessionLedger } from "../watch/ledger.ts";
import type { Suspect } from "./locate.ts";

/** What a task is for. Checks and the planner's own wording key off it; the engine does not. */
export type TaskKind = "code" | "test" | "docs" | "setup" | "feature";

/** One unit of work: what to do, what it may touch, and what must hold afterwards. */
export interface TaskSpec {
  id: string;
  title: string;
  kind: TaskKind;
  /** What to do, in the words you would say to a person. */
  brief: string;
  /** An existing symbol to change: a handle, `path#name` or a unique bare name. */
  target?: string;
  /** Files the task is expected to create or edit. A task with no target needs these. */
  files?: string[];
  /** Task ids that must be accepted before this one starts. */
  deps?: string[];
  /** Check names from the config; absent means every check whose `kinds` allows this task. */
  checks?: string[];
  /** What "done" means, beyond the checks passing. Goes into the brief and to `sgx-finish`. */
  acceptance?: string;
}

/** A check the orchestrator runs. The worker's own account of success is never one of these. */
export interface CheckSpec {
  name: string;
  /**
   * `command` runs a shell line; `tests` runs what covers the task; `drift` is `sgx check`; `shots`
   * screenshots `url` and fails on console errors (skipped without playwright-core).
   */
  kind: "command" | "tests" | "drift" | "shots";
  /** For `command`: the line to run in the worktree. */
  run?: string;
  /** For `shots`: the page to capture. */
  url?: string;
  /** Seconds before the command is killed. */
  timeout?: number;
  /** Restrict the check to these task kinds. */
  kinds?: TaskKind[];
  /** Report the failure, do not fail the attempt on it. */
  optional?: boolean;
}

/** What one check said. `detail` is trimmed: a brief carries it to the next attempt. */
export interface CheckOutcome {
  name: string;
  kind: CheckSpec["kind"];
  passed: boolean;
  optional: boolean;
  /** Skipped checks (no command detected, nothing to cover) pass nothing and fail nothing. */
  skipped: boolean;
  detail: string;
  ms: number;
}

/**
 * A provider target for one role or tier. Provider discovery itself stays jev's.
 *
 * `null` is a value, not an absence: it asks for *nothing* on that field, and clears whatever a
 * layer underneath asked for. That is what lets a profile say "this CLI advertises no effort" —
 * jev refuses an effort a provider cannot serve rather than approximating it, so a tier's `high`
 * has to be removable, not merely overridable.
 */
export interface AgentTarget {
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  budgetUsd?: number | null;
  /**
   * Per task kind, for a tier: the one exception a repository keeps making — "docs go to the cheap
   * model even at the deep tier". Merged over the tier, under the environment and the flags.
   */
  kinds?: Record<string, AgentTarget>;
}

/** A flow entry: a registered stage by name, or one configured inline. */
export type FlowStep = string | ({ stage: string; name?: string } & Record<string, JSONValue>);

export type HumanMode = "none" | "gates" | "all";

export interface PreviewConfig {
  url?: string;
  command?: string;
  port?: number;
  dir?: string;
}

export interface HarnessConfig {
  human: HumanMode;
  /** A preset to take defaults from, and the plugins to load before the flow is read. */
  preset?: string;
  plugins?: string[];
  /** A planner a plugin registered, instead of asking a model to write the task graph. */
  planner?: string;
  /** A named cast of providers for the roles and tiers: `sgx build profiles`. */
  profile?: string;
  /** Profiles this repository defines, beside the built-in ones. A name here replaces a built-in. */
  profiles?: Record<string, { description?: string; agents?: Record<string, AgentTarget>; tiers?: Record<string, AgentTarget> }>;
  /**
   * The tasks build a new project rather than change this one, so every worktree is cut from an
   * empty root commit instead of `HEAD` — otherwise the scaffold lands on top of the host
   * repository's own files and nothing it writes can install or type-check.
   */
  greenfield?: boolean;
  /**
   * Where `sgx ui`'s run page previews the app being built (docs/ui-runs.md): a `url`, a `port` on
   * localhost, a `command` that starts a dev server and prints its URL, or a static build `dir`.
   */
  preview?: PreviewConfig;
  /**
   * Named flows, so a flow can be composed of flows: `{"stage": "flow", "use": "harden"}`. The
   * task's own flow is `flow`; everything here is something it (or a `loop`) can call.
   */
  flows?: Record<string, FlowStep[]>;
  attempts: number;
  parallel: number;
  contextBudget: number;
  flow: FlowStep[];
  checks: CheckSpec[];
  agents: Record<string, AgentTarget>;
  tiers: Record<string, AgentTarget>;
}

/** How a stage ended. The engine reads `status`; everything else is for the record. */
export interface StageOutcome {
  status: "ok" | "retry" | "accept" | "stop" | "wait";
  reason?: string;
  /**
   * What to call this outcome, when the stage knows better than the engine — `sgx-finish` names
   * `give-up` and `ask-owner`, which are both a stopped task but not the same story.
   */
  decision?: string;
  data?: JSONValue;
}

/** What a task has accumulated so far. Persisted: this is what `--resume` reloads. */
export interface TaskRun {
  id: string;
  status: "pending" | "running" | "accepted" | "failed" | "waiting" | "skipped";
  attempt: number;
  tier: Tier;
  branch: string | null;
  /** The commit an accepted task left on the run branch. */
  commit: string | null;
  reason: string | null;
  checks: CheckOutcome[];
  stages: { attempt: number; stage: string; status: StageOutcome["status"]; reason: string | null; ms: number }[];
  /** The question the task is waiting on, when `status` is `waiting`. */
  question: string | null;
  mutated: boolean;
  /**
   * Each attempt's `sgx-finish` verdict beside the summary it judged, so a run that gave up can
   * show what the judge objected to rather than only the policy's reason.
   */
  finishes?: { attempt: number; summary: string; target: string | null; reason: string | null; judged?: Record<string, number> }[];
}

/** Everything a stage may read or write. One per task attempt; the engine owns its lifetime. */
export interface StageContext {
  graph: Graph;
  root: string;
  /** Which run this task belongs to: where its log and its inbox live. */
  runId: string;
  /** Prepare everything, spend nothing: the `work` stage stops the attempt instead of running. */
  dryRun: boolean;
  /** How deep in nested flows this is. A sub-flow may not nest without end. */
  depth: number;
  /** The worktree this task may edit. Nothing outside it is writable. */
  dir: string;
  task: TaskSpec;
  run: TaskRun;
  config: HarnessConfig;
  /** Facts the graph holds about this task: counts, tests, drift, the target if it has one. */
  facts: TaskFacts;
  /** The brief the worker is given. `context` writes it; `work` sends it. */
  brief: string;
  /** What the last attempt produced, for the next brief. */
  previous: { summary: string; detail: string } | null;
  /** The worker's last result, for `verify`, `finish` and `commit`. */
  work: WorkResult | null;
  /** What the last `verify` measured. `finish` reads it; the next brief carries its failures. */
  checks: CheckOutcome[];
  /** Where a `hunt` stage says the last failure points. Seeds the next attempt's context. */
  suspects: Suspect[];
  suspectTests: string[];
  /** What the packed context cost and what the ledger kept out of it. */
  context: { tokens: number; budget: number; references: number; savedBytes: number } | null;
  /** The hunt that located the task, when it was located by one. */
  hunt: HuntResult | null;
  /** Set when a provider failed after it may already have written files (jev's `mutated`). */
  mutated: boolean;
  /** Answers the owner has given, in order; every attempt's brief carries them. */
  answers: string[];
  ask: PolicyAsk;
  asker: Asker | null;
  ledger: SessionLedger;
  /**
   * Run one worker. Guarded, budgeted and claimed by the engine. `id` is what the claim is keyed
   * by beside the commit and the attempt — a sub-task passes its own, so two workers inside one
   * attempt are two edits rather than one duplicate.
   */
  runWork: (brief: string, dir: string, tier: Tier, attempt: number, id?: string, target?: AgentTarget) => Promise<WorkResult>;
  /** Run the task's checks in `dir`. */
  runChecks: (dir: string) => Promise<CheckOutcome[]>;
  /**
   * Commit what the worktree holds, on the task's own branch. The engine removes the agent wiring
   * it seeded first, so the branch carries the work and nothing else; it returns the commit, or
   * null when there was nothing to commit.
   */
  commit: (message: string) => Promise<string | null>;
  log: (event: string, data: Record<string, JSONValue>) => void;
  /** The attempt's live stream (docs/ui-runs.md), when the task belongs to a run. Best effort. */
  live?: (event: Omit<LiveEvent, "t">) => void;
  /** Requests spent on policies so far, so a run can report what it asked. */
  spend: { requests: number };
}

/** Evaluate a compiled policy: one round trip, one verdict. */
export type PolicyAsk = (policy: unknown, input: JSONValue) => Promise<Verdict>;

export interface Verdict {
  action: string;
  target: string | null;
  reason: string | null;
  question?: string;
  /** The judge's yes-probability per question, when it was asked: what a verdict turned on. */
  judged?: Record<string, number>;
}

/** What the graph knows about a task before any model is asked anything. */
export interface TaskFacts {
  target: { handle: string; qualname: string; path: string; line: number; id: number } | null;
  /** Files the task would touch: declared, the target's, its tests, impact ∩ co-change. */
  footprint: string[];
  callers: number;
  callerFiles: number;
  tests: string[];
  drift: number;
  /** 0 trivial, 1 moderate, 2 dangerous, from the semantic layer; -1 when it has no opinion. */
  risk: number;
  /** The target's own source, for `sgx-route`. Empty for a task with no code yet. */
  source: string;
  /** The stacks this repository uses, one label each — the planner's and the worker's context. */
  stack: string[];
}

/** A stage the engine can run by name. `registerStage` adds one; the config reaches it by name. */
export interface Stage {
  name: string;
  run(ctx: StageContext, options: Record<string, JSONValue>): Promise<StageOutcome>;
}
