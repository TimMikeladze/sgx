/**
 * Verification, run by the orchestrator.
 *
 * `sgx loop` verified one thing: the tests that cover the symbol it was fixing. That is the right
 * check for a defect and the wrong one for everything else — a new file has no covering tests, and
 * a repository that type-checks is not verified by its test runner alone. A check here is a
 * declared thing with a name, so a task can ask for some of them and a repository can add its own
 * without touching this file.
 *
 * The worker's claim that it passed is never one of these. It is evidence for `sgx-finish`, and
 * the checks are the facts.
 */
import { check as contractCheck } from "../analysis/check.ts";
import { gitOk } from "../git/git.ts";
import type { Graph } from "../db/graph.ts";
import { commandFor, type ProbeCommands } from "../loop/runner.ts";
import { join } from "node:path";
import { capture } from "./capture.ts";
import type { CheckOutcome, CheckSpec } from "./types.ts";
import { unshimmed } from "../claude/shims.ts";

export const DEFAULT_TIMEOUT = 300;
/** Lines of a failing command kept for the next attempt's brief. */
export const DETAIL_LINES = 20;

export interface CheckInput {
  graph: Graph;
  /** The worktree the checks run in. */
  dir: string;
  /** Test files that cover this task, from `testFilesFor` or the task's declared files. */
  tests: string[];
  /** How this repository runs one test file; null when none was detected. */
  commands: ProbeCommands | null;
  /** Contract findings before the attempt, so only *new* drift counts against it. */
  driftBefore: number;
  /**
   * The worktree is a new project cut from an empty commit (`greenfield`). The graph indexes the
   * host repository, not it, so a drift count would measure someone else's working tree.
   */
  greenfield?: boolean;
  /** Where a `shots` check writes its screenshots: the run's `shots/` directory. */
  shotsDir?: string;
}

const tail = (text: string, lines = DETAIL_LINES): string => text.trim().split("\n").slice(-lines).join("\n");

/** Run one shell line in the worktree. A non-zero exit fails the check. */
export async function runCommand(dir: string, line: string, timeoutSeconds = DEFAULT_TIMEOUT): Promise<{ passed: boolean; detail: string }> {
  const args = line.trim().split(/\s+/).filter(Boolean);
  if (args.length === 0) return { passed: true, detail: "nothing to run" };
  try {
    const child = Bun.spawn(args, { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...unshimmed(), CI: "1" } });
    const timer = setTimeout(() => child.kill(), timeoutSeconds * 1000);
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const code = await child.exited;
    clearTimeout(timer);
    return code === 0 ? { passed: true, detail: tail(out || err, 3) } : { passed: false, detail: `${line}\n${tail(err || out)}` };
  } catch (err) {
    return { passed: false, detail: `${line} could not be run (${err instanceof Error ? err.message : String(err)})` };
  }
}

/** The covering tests, each run as its own command so the first failure names the file. */
export async function runTests(input: CheckInput, timeout: number): Promise<{ passed: boolean; detail: string; skipped: boolean }> {
  if (!input.commands) return { passed: false, detail: "no test command was detected, so nothing could be verified", skipped: false };
  if (input.tests.length === 0) {
    // A task that changes covered code and a task that creates a file are different cases, and the
    // caller decides which: it passes the tests it wants run. An empty list means nothing covers
    // this work, which is not a pass.
    return { passed: false, detail: "nothing covers this work; the harness will not accept a change it cannot check", skipped: false };
  }
  for (const test of input.tests) {
    const args = commandFor(input.commands.file, test);
    const result = await runCommand(input.dir, args.join(" "), timeout);
    if (!result.passed) return { ...result, skipped: false };
  }
  return { passed: true, detail: `${input.tests.length} covering test file${input.tests.length === 1 ? "" : "s"} pass`, skipped: false };
}

/** `sgx check` over the repository, counted against what it said before the attempt. */
export async function runDrift(input: CheckInput): Promise<{ passed: boolean; detail: string; newDrift: number }> {
  const after = await contractCheck(input.graph, { mode: "diff" });
  const newDrift = Math.max(0, after.findings.length - input.driftBefore);
  if (newDrift === 0) return { passed: true, detail: "no new contract drift", newDrift };
  const named = after.findings.slice(0, 5).map((f) => `${f.rule} ${f.path}:${f.line} ${f.message}`);
  return { passed: false, detail: `${newDrift} new contract finding${newDrift === 1 ? "" : "s"}\n${named.join("\n")}`, newDrift };
}

/** Screenshot a page; console errors or a page that will not load fail it, a missing driver skips it. */
export async function runShots(url: string, outDir: string, root: string): Promise<{ passed: boolean; detail: string; skipped?: boolean }> {
  const r = await capture({ url, outDir, root });
  if ("skipped" in r) return { passed: true, detail: `skipped: ${r.skipped}`, skipped: true };
  const bad = r.shots.filter((s) => !s.ok || s.consoleErrors.length > 0);
  if (bad.length === 0) return { passed: true, detail: `${r.shots.length} screenshots of ${url}, no console errors` };
  return { passed: false, detail: tail(bad.map((s) => `${s.viewport}: ${s.error ?? s.consoleErrors.join("\n")}`).join("\n")) };
}

/** Run every check a task asked for, in order, and report each one. */
export async function runChecks(specs: CheckSpec[], input: CheckInput): Promise<CheckOutcome[]> {
  const out: CheckOutcome[] = [];
  for (const spec of specs) {
    const started = performance.now();
    const timeout = spec.timeout ?? DEFAULT_TIMEOUT;
    let result: { passed: boolean; detail: string; skipped?: boolean };
    if (spec.kind === "command") result = await runCommand(input.dir, spec.run ?? "", timeout);
    else if (spec.kind === "tests") result = await runTests(input, timeout);
    else if (spec.kind === "shots") result = await runShots(spec.url ?? "", input.shotsDir ?? join(input.dir, ".sgx-shots"), input.dir);
    else if (input.greenfield) result = { passed: true, detail: "skipped: a greenfield worktree is not the repository the graph indexes", skipped: true };
    else result = await runDrift(input);
    out.push({
      name: spec.name,
      kind: spec.kind,
      passed: result.passed,
      optional: spec.optional === true,
      skipped: result.skipped === true,
      detail: result.detail,
      ms: performance.now() - started,
    });
  }
  return out;
}

/**
 * What a worker actually changed in its worktree.
 *
 * `git diff --name-only HEAD` was enough while the harness only fixed defects, and it is wrong for
 * anything that creates a file: a new file is untracked, and a diff against HEAD does not see it.
 * `status --porcelain` sees both, which is what "did this task change anything" has to mean.
 */
export async function changedFiles(dir: string): Promise<string[]> {
  const out = await gitOk(dir, ["status", "--porcelain", "--untracked-files=all"]).catch(() => "");
  return out
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    // A rename is printed as `old -> new`; the new path is the one that exists.
    .map((path) => (path.includes(" -> ") ? path.split(" -> ")[1]!.trim() : path))
    .map((path) => (path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path));
}

/** An attempt passes when every check that is not optional and not skipped passed. */
export function passed(outcomes: CheckOutcome[]): boolean {
  const counted = outcomes.filter((o) => !o.optional && !o.skipped);
  return counted.length > 0 && counted.every((o) => o.passed);
}

/** What the next attempt's brief is told about the failures. */
export function failureDetail(outcomes: CheckOutcome[]): string {
  const failed = outcomes.filter((o) => !o.passed && !o.skipped);
  if (failed.length === 0) return outcomes.map((o) => o.detail).filter(Boolean).join("\n");
  return failed.map((o) => `[${o.name}]${o.optional ? " (optional)" : ""}\n${o.detail}`).join("\n\n");
}

/**
 * New contract findings the `drift` check counted, for `sgx-finish`. An optional drift check is
 * reported but never counted: `sgx-finish` retries on drift, and optional means it may not gate.
 */
export function driftOf(outcomes: CheckOutcome[]): number {
  const drift = outcomes.find((o) => o.kind === "drift");
  if (!drift || drift.passed || drift.optional || drift.skipped) return 0;
  const n = Number(drift.detail.split(" ")[0]);
  return Number.isFinite(n) ? n : 1;
}
