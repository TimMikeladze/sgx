/**
 * `sgx loop`: from a symptom to a verified fix, on a branch of its own.
 *
 * ```text
 * LOCATE  sgx hunt, or a handle you already know
 * ROUTE   sgx-route picks a tier from the graph's own numbers, or hands it to a person
 * WORK    a worker agent edits in an isolated worktree, through jev's provider spine
 * VERIFY  the loop runs the covering tests and re-checks for contract drift
 * FINISH  sgx-finish accepts, retries with what failed attached, asks, or gives up
 * ```
 *
 * The working tree is never touched: the work happens in `git worktree` on a new branch, and
 * landing it is a separate, explicit step. The loop runs checks itself and never takes the
 * worker's word for them.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONValue } from "@jev/core";
import { check } from "../analysis/check.ts";
import { impact, resolveTargets, testFilesFor } from "../analysis/impact.ts";
import type { Graph } from "../db/graph.ts";
import { git, gitOk } from "../git/git.ts";
import { conceptsOfSymbol } from "../semantic/store.ts";
import { makeWorkerDispatcher, workDecision } from "./dispatch.ts";
import { hunt, type HuntResult, type Verdict } from "./hunt.ts";
import { judgeAvailable, neutralAnswers, typesafeAsker, type Asker } from "./jev.ts";
import { finishPolicy, type FinishInput } from "./policies/finish.ts";
import { routePolicy, type RouteInput } from "./policies/route.ts";
import { commandFor, detectProbeCommand, type ProbeCommands } from "./runner.ts";
import { runWorker, type Tier, type WorkResult } from "./worker.ts";

export const DEFAULT_ATTEMPTS = 3;

export interface FixOptions {
  /** Skip the hunt: fix this symbol. */
  target?: string;
  attempts?: number;
  asker?: Asker | null;
  /** Do everything except call a worker; report the brief it would have sent. */
  dryRun?: boolean;
  provider?: string;
  model?: string;
  budgetUsd?: number;
  /** Replace the worker, for tests. */
  work?: (brief: string, directory: string, tier: Tier) => Promise<WorkResult>;
  /** Replace the verification step, for tests. */
  verify?: (directory: string, tests: string[]) => Promise<{ passed: boolean; detail: string }>;
  commands?: ProbeCommands | null;
  /** Keep the worker journal in memory instead of `.sgx/journal.db`. Tests use it. */
  memoryJournal?: boolean;
}

export interface Attempt {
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
}

export interface FixResult {
  symptom: string;
  /** What is being fixed, once located. */
  target: { handle: string; qualname: string; path: string; line: number } | null;
  hunt: HuntResult | null;
  route: Verdict;
  tier: Tier | null;
  /** The branch the work is on, and the worktree it happened in (removed afterwards). */
  branch: string | null;
  attempts: Attempt[];
  decision: Verdict;
  /** `git diff --stat` of the accepted work. */
  diffstat: string;
  requests: number;
  judged: boolean;
  brief: string;
}

const verdictOf = (d: { action: string; target: string | null; reason: string | null; data?: unknown }): Verdict => {
  const question = (d.data as { question?: unknown } | null)?.question;
  return { action: d.action, target: d.target, reason: d.reason, ...(typeof question === "string" ? { question } : {}) };
};

/** The brief a worker is given: the symptom, the code, how it is covered, and what failed before. */
export function briefFor(opts: {
  symptom: string;
  target: { qualname: string; path: string; line: number };
  source: string;
  tests: string[];
  callers: string;
  previous?: { summary: string; detail: string };
}): string {
  const lines = [
    `Fix this defect in ${opts.target.path}.`,
    "",
    `## Symptom`,
    opts.symptom,
    "",
    `## The code`,
    `${opts.target.qualname} — ${opts.target.path}:${opts.target.line}`,
    "```",
    opts.source,
    "```",
    "",
    `## What depends on it`,
    opts.callers,
    "",
    `## How it is covered`,
    opts.tests.length ? opts.tests.map((t) => `- ${t}`).join("\n") : "- nothing covers it; add a test that fails before your change and passes after",
  ];
  if (opts.previous) {
    lines.push("", "## The last attempt failed", opts.previous.summary, "", "What the checks said:", "```", opts.previous.detail, "```");
  }
  return lines.join("\n");
}

/** Run the covering tests in the worktree. */
async function runTests(dir: string, tests: string[], commands: ProbeCommands | null): Promise<{ passed: boolean; detail: string }> {
  if (!commands) return { passed: false, detail: "no test command was detected, so nothing could be verified" };
  if (tests.length === 0) return { passed: false, detail: "nothing covers this symbol; the loop will not accept a change it cannot check" };
  for (const test of tests) {
    const args = commandFor(commands.file, test);
    const child = Bun.spawn(args, { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, CI: "1" } });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const code = await child.exited;
    if (code !== 0) return { passed: false, detail: `${args.join(" ")}\n${(err || out).trim().split("\n").slice(-20).join("\n")}` };
  }
  return { passed: true, detail: `${tests.length} covering test file${tests.length === 1 ? "" : "s"} pass` };
}

/** Locate, fix, verify. Returns without touching the repository's working tree. */
export async function fix(graph: Graph, root: string, symptom: string, opts: FixOptions = {}): Promise<FixResult> {
  const attempts = opts.attempts ?? DEFAULT_ATTEMPTS;
  const asker = opts.asker === undefined ? (judgeAvailable() ? typesafeAsker() : null) : opts.asker;
  const commands = opts.commands === undefined ? detectProbeCommand(root) : opts.commands;
  let requests = 0;

  const ask = async (policy: Awaited<ReturnType<typeof routePolicy>>, input: JSONValue) => {
    const built = policy.buildState(input);
    const questions = policy.questions(built.state);
    let answers: Record<string, JSONValue>;
    if (asker) {
      const asked = await asker.ask(built.state, questions);
      answers = asked.answers;
      requests += 1;
    } else {
      answers = neutralAnswers(questions);
    }
    return verdictOf(policy.decide(answers, { facts: built.facts, state: built.state }));
  };

  const empty = (reason: string, over: Partial<FixResult> = {}): FixResult => ({
    symptom, target: null, hunt: null,
    route: { action: "escalate", target: "review", reason },
    tier: null, branch: null, attempts: [],
    decision: { action: "escalate", target: "review", reason },
    diffstat: "", requests, judged: asker !== null, brief: "",
    ...over,
  });

  // 1. Locate — a handle if one was given, otherwise a hunt.
  let found: { handle: string; qualname: string; path: string; line: number; id: number } | null = null;
  let huntResult: HuntResult | null = null;
  if (opts.target) {
    const lookup = resolveTargets(graph, [opts.target]);
    if ("error" in lookup || lookup.symbols.length === 0) return empty(`'${opts.target}' is not a symbol in this repository`);
    const s = lookup.symbols[0]!;
    found = { handle: s.handle, qualname: s.qualname, path: s.path, line: s.startLine, id: s.id };
  } else {
    huntResult = await hunt(graph, root, symptom, { ...(asker === null ? { asker: null } : {}), runner: null, dryRun: true });
    requests += huntResult.requests;
    if (huntResult.decision.target !== "accept") {
      const leader = huntResult.top[0];
      const c = leader ? huntResult.candidates.find((x) => x.handle === leader.handle) : undefined;
      return empty(
        c
          ? `the hunt did not settle on one symbol — its best guess is ${c.qualname} at ${c.path}:${c.line}. Pass --target to fix it anyway.`
          : (huntResult.decision.reason ?? "nothing to fix"),
        { hunt: huntResult },
      );
    }
    const leader = huntResult.top[0]!;
    const c = huntResult.candidates.find((x) => x.handle === leader.handle)!;
    found = { handle: c.handle, qualname: c.qualname, path: c.path, line: c.line, id: c.id };
  }

  // 2. Route — the numbers are the graph's, so only two questions are left.
  const blast = impact(graph, [{ id: found.id } as never]);
  const tests = testFilesFor(graph, [found.id]);
  // The semantic layer's own risk score, where it has one: 0 trivial, 1 moderate, 2 dangerous.
  const judged = conceptsOfSymbol(graph, found.handle)[0];
  const before = await check(graph, { mode: "diff" });
  const source = await sourceOf(root, found.path, found.line);
  const routeInput: RouteInput = {
    brief: symptom,
    target: `${found.qualname}  ${found.path}:${found.line}`,
    source,
    callers: blast.callerCount,
    callerFiles: blast.callerFiles,
    tests: tests.length,
    drift: before.findings.filter((f) => f.path === found.path).length,
    risk: judged?.risk ?? -1,
    churn: 0,
    attempt: 1,
  };
  const route = await ask(await routePolicy(), routeInput as unknown as JSONValue);
  if (route.action !== "assign") return empty(route.reason ?? "routed away from the loop", { target: found, hunt: huntResult, route });
  let tier = (route.target ?? "standard") as Tier;

  // 3. Work, verify, finish — in a worktree, on a branch of its own.
  const branch = `sgx/fix-${Date.now().toString(36)}`;
  const dir = await mkdtemp(join(tmpdir(), "sgx-fix-"));
  const added = await git(root, ["worktree", "add", "-b", branch, "--quiet", dir, "HEAD"]);
  if (added.code !== 0) return empty(`could not create a worktree: ${added.stderr.trim().slice(0, 160)}`, { target: found, hunt: huntResult, route });

  const attemptsRun: Attempt[] = [];
  let decision: Verdict = { action: "escalate", target: "review", reason: "no attempt was made" };
  let brief = "";
  let previous: { summary: string; detail: string } | undefined;
  const head = (await gitOk(root, ["rev-parse", "HEAD"]).catch(() => "")).trim().slice(0, 12);
  // A worker is the most expensive thing here, so it is a declared action with a budget and a
  // claim — the same guard a ten-millisecond test probe already had.
  const guard = await makeWorkerDispatcher(
    root,
    async (workBrief, directory, workTier) =>
      (opts.work
        ? await opts.work(workBrief, directory, workTier as Tier)
        : await runWorker({
            brief: workBrief, directory, tier: workTier as Tier,
            ...(opts.provider ? { provider: opts.provider } : {}),
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.budgetUsd ? { budgetUsd: opts.budgetUsd } : {}),
          })) as unknown as JSONValue,
    { ...(opts.memoryJournal ? { memory: true } : {}) },
  );
  try {
    for (let n = 1; n <= attempts; n++) {
      brief = briefFor({
        symptom,
        target: found,
        source,
        tests,
        callers: blast.summary,
        ...(previous ? { previous } : {}),
      });
      if (opts.dryRun) {
        decision = { action: "escalate", target: "dry-run", reason: "the brief was prepared; no worker was called" };
        break;
      }
      const outcome = await guard.run(
        { target: found.handle, attempt: n } as unknown as JSONValue,
        workDecision({ brief, directory: dir, tier }),
        // The same brief, at the same commit, on the same attempt is the same edit: worth reusing
        // after an interruption, never worth paying a frontier model for twice.
        `${found.handle}:${head}:${n}`,
      );
      const work = outcome.result as WorkResult | null;
      if (!work || typeof work.summary !== "string") {
        decision = { action: "escalate", target: "review", reason: `the worker did not run: ${outcome.status}` };
        break;
      }

      const changedFiles = (await gitOk(dir, ["diff", "--name-only", "HEAD"]).catch(() => "")).split("\n").filter(Boolean);
      const verified = opts.verify ? await opts.verify(dir, tests) : await runTests(dir, tests, commands);
      // Drift is re-derived from the worktree's own diff, not from the worker's account of it.
      const after = await check(graph, { mode: "diff" });
      const newDrift = Math.max(0, after.findings.length - before.findings.length);

      const finishInput: FinishInput = {
        task: `fix ${found.qualname} in ${found.path}: ${symptom}`,
        summary: work.summary,
        passed: verified.passed,
        newDrift,
        changed: changedFiles.length,
        attempt: n,
        maxAttempts: attempts,
        status: work.status,
      };
      const finish = await ask(await finishPolicy(), finishInput as unknown as JSONValue);
      attemptsRun.push({
        n, tier,
        summary: work.summary,
        status: work.status,
        changed: changedFiles,
        passed: verified.passed,
        newDrift,
        detail: verified.detail,
        finish,
        provider: work.provider,
        model: work.model,
        cost: work.cost,
      });
      decision = finish;
      if (finish.target !== "retry") break;
      previous = { summary: work.summary, detail: verified.detail };
      // A failed attempt climbs the ladder, which is what `attempt` means to sgx-route.
      const again = await ask(await routePolicy(), { ...routeInput, attempt: n + 1 } as unknown as JSONValue);
      if (again.action === "assign") tier = (again.target ?? tier) as Tier;
    }

    const accepted = decision.target === "accept";
    const diffstat = accepted ? await gitOk(dir, ["diff", "--stat", "HEAD"]).catch(() => "") : "";
    if (accepted) {
      // The work is committed on its own branch. Landing it stays a separate, explicit act.
      await gitOk(dir, ["add", "-A"]).catch(() => {});
      await git(dir, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", `fix: ${found.qualname} — ${symptom.slice(0, 60)}`]);
    }
    return {
      symptom, target: found, hunt: huntResult, route, tier, branch: accepted ? branch : null,
      attempts: attemptsRun, decision, diffstat, requests, judged: asker !== null, brief,
    };
  } finally {
    guard.close();
    await git(root, ["worktree", "remove", "--force", dir]).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (decision.target !== "accept") await git(root, ["branch", "-D", branch]).catch(() => {});
    await git(root, ["worktree", "prune"]).catch(() => {});
  }
}

/** The symbol's own lines, for the brief. */
async function sourceOf(root: string, path: string, line: number): Promise<string> {
  try {
    const text = await Bun.file(join(root, path)).text();
    return text.split("\n").slice(Math.max(0, line - 1), line + 40).join("\n").slice(0, 2400);
  } catch {
    return "";
  }
}
