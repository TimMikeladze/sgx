/**
 * The engine: one task, through its flow, in a worktree of its own.
 *
 * Everything `fix()` did around its hard-coded sequence lives here, and nothing of what it decided:
 * the worktree and the branch, the agent wiring that must reach the worker and must not reach the
 * commit, jev's dispatcher with a budget and an idempotency claim per attempt, the per-attempt
 * record, and the cleanup that runs whatever happened. What to do at each step is the flow's.
 *
 * The rules that are not negotiable live here too, because they are about the directory rather
 * than about the task:
 *
 * - a provider failure that may have edited files (`mutated`) ends the task — jev's workspace rule
 *   is never to hand that directory to another provider, and a retry is exactly that hand-off;
 * - the partial work of such a failure is committed as `wip:` and the branch kept, because "may
 *   have edited" is the one failure worth looking at;
 * - the checks are run by the orchestrator, never by the worker.
 */
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONValue } from "jevlang";
import { check } from "../analysis/check.ts";
import type { Graph } from "../db/graph.ts";
import { git, gitOk } from "../git/git.ts";
import { makeWorkerDispatcher, workDecision } from "../loop/dispatch.ts";
import type { HuntResult } from "../loop/hunt.ts";
import { judgeAvailable, neutralAnswers, typesafeAsker, type Asker } from "../loop/jev.ts";
import { recordWork } from "../loop/record.ts";
import { detectProbeCommand, type ProbeCommands } from "../loop/runner.ts";
import { forgetFxTrust, runWorker, type Tier, type WorkResult } from "../loop/worker.ts";
import { SessionLedger } from "../watch/ledger.ts";
import { changedFiles, driftOf, failureDetail, passed, runChecks as runCheckSpecs } from "./checks.ts";
import { checksFor } from "./config.ts";
import { resolveTarget } from "./target.ts";
import { factsFor } from "./facts.ts";
import { appendLive, RUN_DIR } from "./live.ts";
import type { Located, Suspect } from "./locate.ts";
import { readInbox } from "./owner.ts";
import { runSteps } from "./stages.ts";
import type { AgentTarget, CheckOutcome, HarnessConfig, PolicyAsk, StageContext, StageOutcome, TaskFacts, TaskRun, TaskSpec, Verdict } from "./types.ts";

/**
 * How an agent reaches sgx: `.mcp.json` names the server, `AGENTS.md` says to use it. Both are
 * commonly untracked — `sgx init` writes them and repositories often gitignore them — so a worktree
 * checked out of HEAD does not have them, and a worker in it would grep a repository sgx has
 * already indexed. They are copied in for the run and removed before anything is committed.
 */
export const AGENT_FILES = [".mcp.json", "AGENTS.md"];

/** Copy the agent's wiring into a fresh worktree. Returns what was copied, to be removed after. */
export async function seedAgentFiles(root: string, dir: string): Promise<string[]> {
  const copied: string[] = [];
  for (const name of AGENT_FILES) {
    if (!existsSync(join(root, name)) || existsSync(join(dir, name))) continue;
    try {
      await copyFile(join(root, name), join(dir, name));
      copied.push(name);
    } catch {
      // Wiring is a courtesy: a worker without it is worse, not broken.
    }
  }
  return copied;
}

/** One attempt, as the record keeps it. `sgx loop`'s `Attempt` is this shape. */
export interface AttemptRecord {
  n: number;
  tier: Tier;
  summary: string;
  status: string;
  changed: string[];
  passed: boolean;
  newDrift: number;
  detail: string;
  finish: Verdict;
  provider: string | null;
  model: string | null;
  cost: JSONValue | null;
  checks: CheckOutcome[];
  mutated?: boolean;
}

export interface TaskResult {
  task: TaskSpec;
  run: TaskRun;
  facts: TaskFacts | null;
  /** The hunt that located it, when it was located by one. */
  hunt: HuntResult | null;
  route: Verdict;
  decision: Verdict;
  attempts: AttemptRecord[];
  brief: string;
  branch: string | null;
  diffstat: string;
  suspects: Suspect[];
  context: { tokens: number; budget: number; references: number; savedBytes: number } | null;
  requests: number;
  judged: boolean;
  mutated: boolean;
}

export interface EngineOptions {
  config: HarnessConfig;
  /** `undefined` asks TypeSafe when a key is present; `null` is facts-only. */
  asker?: Asker | null;
  ledger?: SessionLedger;
  /** What the worktree is cut from. `HEAD` by default; a run stacks tasks by passing a branch. */
  base?: string;
  /** Branch name prefix. `sgx loop` keeps `sgx/fix-`; a run uses `sgx/task-`. */
  branchPrefix?: string;
  /** Where the inbox and the log live. */
  runId?: string;
  /** Prepare the brief, call no worker. */
  dryRun?: boolean;
  memoryJournal?: boolean;
  commands?: ProbeCommands | null;
  /** Replace the worker, for tests. */
  work?: (brief: string, directory: string, tier: Tier, attempt: number) => Promise<WorkResult>;
  /** Replace verification, for tests. */
  verify?: (directory: string, tests: string[]) => Promise<CheckOutcome[]>;
  /** A target this caller already located, so the engine does not hunt for it again. */
  located?: Located;
  /** One-run provider overrides, which beat the config's targets. */
  provider?: string;
  model?: string;
  budgetUsd?: number;
  log?: (event: string, data: Record<string, JSONValue>) => void;
  /** Refuse the task when nothing could be located. `sgx loop` needs a symbol; a feature does not. */
  requireTarget?: boolean;
}

const verdict = (action: string, target: string | null, reason: string | null): Verdict => ({ action, target, reason });

/** One policy round trip, counted. */
export function makeAsk(asker: Asker | null, spend: { requests: number }): PolicyAsk {
  return async (policy, input) => {
    const compiled = policy as {
      buildState(i: JSONValue): { state: JSONValue; facts: Record<string, JSONValue> };
      questions(state: JSONValue): Record<string, import("jevlang").QuestionSchema>;
      decide(answers: Record<string, JSONValue>, context: { facts: Record<string, JSONValue>; state: JSONValue }): { action: string; target: string | null; reason: string | null; data?: unknown };
    };
    const built = compiled.buildState(input);
    const questions = compiled.questions(built.state);
    let answers: Record<string, JSONValue>;
    if (asker) {
      const asked = await asker.ask(built.state, questions);
      answers = asked.answers;
      spend.requests += 1;
    } else {
      answers = neutralAnswers(questions);
    }
    const decision = compiled.decide(answers, { facts: built.facts, state: built.state });
    const question = (decision.data as { question?: unknown } | null)?.question;
    const judged: Record<string, number> = {};
    if (asker) {
      for (const [id, answer] of Object.entries(answers)) {
        const p = (answer as { noul?: unknown } | null)?.noul;
        if (typeof p === "number") judged[id] = Math.round(p * 1000) / 1000;
      }
    }
    return {
      action: decision.action,
      target: decision.target,
      reason: decision.reason,
      ...(typeof question === "string" ? { question } : {}),
      ...(Object.keys(judged).length ? { judged } : {}),
    };
  };
}

/** Run one task through its flow. The repository's working tree is never touched. */
/**
 * `git -c` flags for a commit the harness makes: signing off, and an identity of its own when the
 * machine has none configured — a CI runner or a fresh container — since a worker's commit is not
 * the person's commit and must not fail for want of `user.email`.
 */
async function commitConfig(dir: string): Promise<string[]> {
  const flags = ["-c", "commit.gpgsign=false"];
  const email = (await git(dir, ["config", "user.email"])).stdout.trim();
  return email ? flags : [...flags, "-c", "user.name=sgx", "-c", "user.email=sgx@localhost"];
}

export async function runTask(graph: Graph, root: string, task: TaskSpec, opts: EngineOptions): Promise<TaskResult> {
  const config = opts.config;
  const asker = opts.asker === undefined ? (judgeAvailable() ? typesafeAsker() : null) : opts.asker;
  const commands = opts.commands === undefined ? detectProbeCommand(root) : opts.commands;
  const spend = { requests: 0 };
  const ask = makeAsk(asker, spend);
  const log = opts.log ?? (() => {});
  const ledger = opts.ledger ?? new SessionLedger(graph);

  const run: TaskRun = {
    id: task.id,
    status: "running",
    attempt: 1,
    tier: "standard",
    branch: null,
    commit: null,
    reason: null,
    checks: [],
    stages: [],
    question: null,
    mutated: false,
  };

  /** The attempt's live stream; only a task that belongs to a run has one. */
  const live = (event: Parameters<NonNullable<StageContext["live"]>>[0]) => {
    if (opts.runId) appendLive(root, opts.runId, task.id, run.attempt, event);
  };

  const bail = (reason: string, over: Partial<TaskResult> = {}): TaskResult => {
    run.status = "failed";
    run.reason = reason;
    return {
      task, run, facts: null, hunt: null,
      route: verdict("escalate", "review", reason),
      decision: verdict("escalate", "review", reason),
      attempts: [], brief: "", branch: null, diffstat: "", suspects: [], context: null,
      requests: spend.requests, judged: asker !== null, mutated: false,
      ...over,
    };
  };

  // 1. What the graph knows. One hunt at most, and none for a task that declared its files.
  const located = opts.located;
  const gathered = await factsFor(graph, root, task, { asker, ...(located ? { located } : {}) });
  spend.requests += gathered.requests;
  const facts = gathered.facts;
  const huntResult = located?.hunt ?? null;
  if (!facts.target && (opts.requireTarget || gathered.reason)) {
    return bail(gathered.reason ?? "nothing to work on", { facts, hunt: huntResult });
  }

  // 2. The worktree. Unique per run, not merely per millisecond: several tasks start at once, and
  // two worktrees asking for one branch name is a lock error rather than a merge.
  const branch = `${opts.branchPrefix ?? "sgx/task-"}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const dir = await mkdtemp(join(tmpdir(), "sgx-task-"));
  const base = opts.base ?? "HEAD";
  const added = await git(root, ["worktree", "add", "-b", branch, "--quiet", dir, base]);
  if (added.code !== 0) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    return bail(`could not create a worktree: ${added.stderr.trim().slice(0, 160)}`, { facts, hunt: huntResult });
  }
  run.branch = branch;
  const seeded = await seedAgentFiles(root, dir);

  const head = (await gitOk(root, ["rev-parse", base]).catch(() => "")).trim().slice(0, 12);
  const before = await check(graph, { mode: "diff" });
  const specs = checksFor(config, task);

  // A worker is the most expensive thing here, so it is a declared action with a budget and a
  // claim — the same guard a ten-millisecond test probe already had.
  const guard = await makeWorkerDispatcher(
    root,
    async (brief, directory, tier) =>
      (opts.work
        ? await opts.work(brief, directory, tier as Tier, run.attempt)
        : await runWorker({
            brief,
            directory,
            root,
            tier: tier as Tier,
            ...workerRequestTarget(config, tier as Tier, task.kind, opts, stepOverride),
          })) as unknown as JSONValue,
    { ...(opts.memoryJournal ? { memory: true } : {}) },
  );

  const ctx: StageContext = {
    graph, root, dir, task, run, config, facts,
    runId: opts.runId ?? "loop",
    dryRun: opts.dryRun === true,
    depth: 0,
    brief: "",
    previous: null,
    work: null,
    checks: [],
    suspects: [],
    suspectTests: [],
    context: null,
    hunt: huntResult,
    mutated: false,
    // A resumed task carries the answers a person has already given it, so the worker is not asked
    // the same question twice.
    answers: opts.runId
      ? readInbox(root, opts.runId)
          .filter((e) => e.task === task.id && e.answer)
          .map((e) => `${e.question} → ${e.answer}`)
      : [],
    ask,
    asker,
    ledger,
    spend,
    log: (event, data) => {
      log(event, { task: task.id, attempt: run.attempt, ...data });
      live({ kind: "event", text: event, data });
    },
    live,
    runWork: async (brief, directory, tier, attempt, id, target) => {
      stepOverride = target;
      // The same brief, at the same commit, on the same attempt is the same edit: worth reusing
      // after an interruption, never worth paying a frontier model for twice.
      // Stable across runs on purpose: the same symbol, at the same commit, on the same attempt is
      // the same edit, and an interrupted run must not pay a frontier model for it twice.
      const who = !id || id === task.id ? (facts.target?.handle ?? task.id) : id;
      // The first call of an attempt keeps the plain key, so a resumed run still recognises the
      // edit it already paid for. A second call *within* the attempt — a `loop` stage going round
      // again — is a different edit and says so, or the journal would hand back the first result.
      const round = (asked.get(`${who}:${attempt}`) ?? 0) + 1;
      asked.set(`${who}:${attempt}`, round);
      const claim = `${who}:${head}:${attempt}${round > 1 ? `#${round}` : ""}`;
      let outcome: Awaited<ReturnType<typeof guard.run>>;
      live({ kind: "work", text: brief.slice(0, 1200), data: { tier, claim } });
      try {
        outcome = await guard.run({ task: task.id, attempt } as unknown as JSONValue, workDecision({ brief, directory, tier }), claim);
      } catch (err) {
        // A run that cannot have edited anything gives its claim back: a provider that was logged
        // out once must not make that attempt unrunnable for good.
        if ((err as { mutated?: unknown } | null)?.mutated !== true) await guard.release(claim).catch(() => {});
        throw err;
      }
      const work = outcome.result as WorkResult | null;
      if (!work || typeof work.summary !== "string") throw new Error(`the worker did not run: ${outcome.status}`);
      live({ kind: "result", text: work.summary, data: { status: work.status, provider: work.provider, model: work.model, changed: work.changed } });
      for (const file of work.changed) live({ kind: "tool", tool: "edit", args: { path: file } });
      return work;
    },
    runChecks: async (directory) => {
      const outcomes = opts.verify
        ? await opts.verify(directory, facts.tests)
        : await runCheckSpecs(specs, {
            graph, dir: directory, tests: facts.tests, commands, driftBefore: before.findings.length,
            ...(config.greenfield ? { greenfield: true } : {}),
            ...(opts.runId ? { shotsDir: join(root, RUN_DIR, opts.runId, "shots") } : {}),
          });
      for (const o of outcomes) live({ kind: "check", text: o.name, data: { passed: o.passed, skipped: o.skipped, optional: o.optional, ms: Math.round(o.ms), detail: o.detail.slice(0, 600) } });
      return outcomes;
    },
    commit: async (message) => {
      // The wiring goes before anything is staged: the branch carries the work, not sgx's plumbing.
      for (const name of seeded) await rm(join(dir, name), { force: true }).catch(() => {});
      seeded.length = 0;
      const changed = (await gitOk(dir, ["status", "--porcelain"]).catch(() => "")).trim();
      if (!changed) return null;
      await gitOk(dir, ["add", "-A"]).catch(() => {});
      const committed = await git(dir, [...(await commitConfig(dir)), "commit", "-q", "-m", message]);
      if (committed.code !== 0) return null;
      const sha = (await gitOk(dir, ["rev-parse", "HEAD"]).catch(() => "")).trim();
      run.commit = sha || null;
      return sha || null;
    },
  };

  /** What the current `work` step asked for on its own, if anything. Set just before it runs. */
  let stepOverride: AgentTarget | undefined;

  const attempts: AttemptRecord[] = [];
  /** How often each claimant has been asked to work within one attempt — a sub-loop asks again. */
  const asked = new Map<string, number>();
  let decision: Verdict = verdict("escalate", "review", "no attempt was made");
  let route: Verdict = verdict("assign", "standard", null);
  let kept = false;

  try {
    for (let n = 1; n <= config.attempts; n++) {
      run.attempt = n;
      live({ kind: "attempt", text: `attempt ${n}`, data: { tier: run.tier } });
      ctx.work = null;
      ctx.checks = [];
      // A flow that runs to its end has accepted the task: every stage that wants otherwise says
      // so, and `finish` is the stage that usually does.
      const ran = await runSteps(ctx, config.flow);
      const attemptStatus: StageOutcome["status"] = ran.status;
      const attemptReason: string | null = ran.reason;
      const attemptDecision: string | null = ran.decision;
      // `route` is reported separately, because it is the decision that happens before any spend.
      const routed = run.stages.find((st) => st.attempt === n && st.stage === "route");
      if (routed) route = verdict(routed.status === "ok" ? "assign" : "escalate", routed.status === "ok" ? run.tier : routed.status === "wait" ? "human-gate" : "review", routed.reason);
      if (attemptDecision === "dry-run") decision = verdict("escalate", "dry-run", attemptReason);

      // The attempt's record: what the worker said, what the checks measured, what was decided.
      {
        // Through a local, because the stages mutate `ctx` and the compiler cannot see that from
        // here: the property's declared type is what matters, not what it was initialised to.
        const work = ctx.work as WorkResult | null;
        const changed = await changedFiles(dir);
        const finishVerdict =
          attemptStatus === "accept" ? verdict("assign", "accept", attemptReason)
          : attemptStatus === "retry" ? verdict("assign", "retry", attemptReason)
          : attemptStatus === "wait" ? verdict("assign", "ask-owner", attemptReason)
          : verdict("escalate", "review", attemptReason);
        live({ kind: "end", text: finishVerdict.target ?? "", data: { status: attemptStatus, reason: attemptReason, changed } });
        if (work || ctx.mutated || attemptStatus !== "accept") {
          const cost = (work?.cost ?? null) as { mode?: unknown; usd?: unknown } | null;
          attempts.push({
            n,
            tier: run.tier,
            summary: work?.summary ?? attemptReason ?? "",
            status: work?.status ?? (attemptStatus === "stop" ? "blocked" : "done"),
            changed,
            passed: ctx.checks.length > 0 ? passed(ctx.checks) : false,
            newDrift: driftOf(ctx.checks),
            detail: ctx.checks.length ? failureDetail(ctx.checks) : (attemptReason ?? ""),
            finish: finishVerdict,
            provider: work?.provider ?? null,
            model: work?.model ?? null,
            cost: work?.cost ?? null,
            checks: ctx.checks,
            ...(ctx.mutated ? { mutated: true } : {}),
          });
          if (work || ctx.mutated) {
            recordWork(root, {
              target: facts.target?.handle ?? task.id,
              tier: run.tier,
              attempt: n,
              provider: work?.provider ?? null,
              model: work?.model ?? null,
              costMode: typeof cost?.mode === "string" ? cost.mode : "unreported",
              usd: typeof cost?.usd === "number" ? cost.usd : null,
              status: work?.status ?? "blocked",
              passed: ctx.checks.length > 0 && passed(ctx.checks),
              accepted: attemptStatus === "accept",
              ...(ctx.mutated ? { mutated: true } : {}),
            });
          }
        }
      }

      if (attemptStatus === "accept") {
        decision = verdict("assign", "accept", attemptReason);
        break;
      }
      if (attemptStatus === "stop") {
        if (decision.target !== "dry-run") {
          decision = attemptDecision ? verdict("assign", attemptDecision, attemptReason) : verdict("escalate", "review", attemptReason);
        }
        break;
      }
      if (attemptStatus === "wait") {
        decision = verdict("assign", "ask-owner", attemptReason);
        run.question = attemptReason;
        break;
      }
      if (ctx.mutated) {
        decision = verdict("escalate", "review", "the worker reported that it may have edited the worktree before failing; it is not retried");
        break;
      }
      if (n >= config.attempts) {
        decision = verdict("assign", "give-up", attemptReason ?? "out of attempts");
        break;
      }
      decision = verdict("assign", "retry", attemptReason);
    }

    const accepted = decision.target === "accept";
    run.status = accepted ? "accepted" : decision.target === "ask-owner" ? "waiting" : "failed";
    run.reason = decision.reason;
    run.mutated = ctx.mutated;
    // Work whose checks all passed and that was refused only on judgement is worth a person's look,
    // exactly like a mid-edit failure: throwing it away with the worktree loses what was paid for.
    const reviewed = run.finishes?.at(-1)?.target === "owner-review";
    const passedUnaccepted = (decision.target === "give-up" || reviewed) && !ctx.mutated && ctx.checks.length > 0 && passed(ctx.checks) && (await changedFiles(dir)).length > 0;
    const diffstat = accepted || ctx.mutated || passedUnaccepted ? await gitOk(dir, accepted && run.commit ? ["show", "--stat", "--format=", run.commit] : ["diff", "--stat", "HEAD"]).catch(() => "") : "";
    if (!accepted && (ctx.mutated || passedUnaccepted)) {
      // "May have edited" is the other failure worth looking at: the partial work is committed as a
      // `wip:` and the branch is kept, rather than thrown away with the worktree.
      for (const name of seeded) await rm(join(dir, name), { force: true }).catch(() => {});
      await gitOk(dir, ["add", "-A"]).catch(() => {});
      const why = ctx.mutated ? "a worker failed mid-edit" : reviewed ? "its checks passed; waiting on a person" : "its checks passed but it was not accepted";
      const made = await git(dir, [...(await commitConfig(dir)), "commit", "-q", "-m", `wip: ${task.title} — ${why}`]);
      if (made.code === 0) {
        kept = true;
        if (passedUnaccepted && !reviewed) run.reason = `${run.reason ?? "not accepted"}; its checks passed, so the work is kept on ${branch}`;
      }
    }
    return {
      task, run, facts, hunt: huntResult, route, decision, attempts,
      brief: ctx.brief,
      branch: accepted || kept ? branch : null,
      diffstat,
      suspects: ctx.suspects,
      context: ctx.context,
      requests: spend.requests,
      judged: asker !== null,
      mutated: ctx.mutated,
    };
  } finally {
    await guard.close();
    // Before the directory goes: fx records trust per absolute path and has no way to forget one.
    forgetFxTrust(dir);
    await git(root, ["worktree", "remove", "--force", dir]).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (decision.target !== "accept" && !kept) await git(root, ["branch", "-D", branch]).catch(() => {});
    await git(root, ["worktree", "prune"]).catch(() => {});
  }
}

/**
 * The worker's provider target: role, tier, task kind, environment, the flow step's own fields,
 * then this run's flags — resolved per field, so a tier may raise the model without disturbing the
 * provider a role chose. `sgx build agents` prints the same resolution with its sources.
 */
function workerRequestTarget(config: HarnessConfig, tier: Tier, kind: string, opts: EngineOptions, step?: AgentTarget): { provider?: string; model?: string; effort?: string; budgetUsd?: number } {
  const resolved = resolveTarget(config, {
    role: "worker",
    tier,
    kind,
    ...(step ? { step } : {}),
    flags: {
      ...(opts.provider ? { provider: opts.provider } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.budgetUsd ? { budgetUsd: opts.budgetUsd } : {}),
    },
  });
  return {
    ...(resolved.provider ? { provider: resolved.provider } : {}),
    ...(resolved.model ? { model: resolved.model } : {}),
    ...(resolved.effort ? { effort: resolved.effort } : {}),
    ...(resolved.budgetUsd !== null ? { budgetUsd: resolved.budgetUsd } : {}),
  };
}
