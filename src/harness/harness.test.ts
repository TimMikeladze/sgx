import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONValue } from "jevlang";
import { ConfigError, DEFAULTS, checksFor, configSources, configuredKeys, loadConfig, mergeConfig, workerTarget } from "./config.ts";
import { driftOf, failureDetail, passed, runCommand, runChecks } from "./checks.ts";
import { PlanError, topoOrder, validatePlan } from "./plan.ts";
import { EXAMPLES as OWNER_EXAMPLES, ownerPolicy } from "../loop/policies/owner.ts";
import { finishStage, stageNames, stepOf } from "./stages.ts";
import type { CheckOutcome, TaskSpec } from "./types.ts";

const repoDir = (): string => mkdtempSync(join(tmpdir(), "sgx-harness-"));

test("an unconfigured repository gets the defaults, and a configured one gets its own flow", () => {
  const root = repoDir();
  expect(loadConfig(root)).toEqual(DEFAULTS);

  mkdirSync(join(root, ".sgx"), { recursive: true });
  writeFileSync(
    join(root, ".sgx/harness.json"),
    JSON.stringify({
      human: "gates",
      parallel: 4,
      flow: ["route", "context", "work", { stage: "command", name: "format", run: "bun run format" }, "verify", "finish", "commit"],
      checks: [{ kind: "command", name: "types", run: "bun run typecheck" }, { kind: "tests" }],
      agents: { worker: { provider: "fx" } },
      tiers: { deep: { model: "opus" } },
    }),
  );
  const config = loadConfig(root);
  expect(config.human).toBe("gates");
  expect(config.parallel).toBe(4);
  expect(config.checks.map((c) => c.name)).toEqual(["types", "tests"]);
  expect(stepOf(config.flow[3]!)).toEqual({ stage: "command", label: "format", options: { run: "bun run format" } });
  // A tier merges over the worker's own target: roles express purpose, tiers express escalation.
  expect(workerTarget(config, "deep")).toEqual({ provider: "fx", model: "opus", effort: "high" });
  // A command-line override beats the file.
  expect(loadConfig(root, { parallel: 1 }).parallel).toBe(1);
});

test("a flow may only name stages that exist, and a bad config says what is wrong", () => {
  expect(stageNames()).toContain("work");
  expect(stageNames()).toContain("command");
  expect(() => mergeConfig({ human: "sometimes" })).toThrow(ConfigError);
  expect(() => mergeConfig({ attempts: 0 })).toThrow(ConfigError);
  expect(() => mergeConfig({ checks: [{ kind: "command" }] })).toThrow(/needs a 'run' line/);
  expect(() => mergeConfig({ flow: [{ name: "x" }] })).toThrow(ConfigError);
});

test("a task takes the checks its kind allows, or exactly the ones it named", () => {
  const config = mergeConfig({
    checks: [
      { kind: "tests" },
      { kind: "drift" },
      { kind: "command", name: "docs", run: "echo docs", kinds: ["docs"] },
    ],
  });
  const code: TaskSpec = { id: "t1", title: "x", kind: "code", brief: "x" };
  expect(checksFor(config, code).map((c) => c.name)).toEqual(["tests", "drift"]);
  expect(checksFor(config, { ...code, kind: "docs" }).map((c) => c.name)).toEqual(["tests", "drift", "docs"]);
  expect(checksFor(config, { ...code, checks: ["drift"] }).map((c) => c.name)).toEqual(["drift"]);
});

test("an attempt passes only when every check that counts passed", () => {
  const check = (over: Partial<CheckOutcome>): CheckOutcome => ({ name: "c", kind: "command", passed: true, optional: false, skipped: false, detail: "", ms: 1, ...over });
  expect(passed([check({}), check({ name: "d" })])).toBe(true);
  expect(passed([check({}), check({ name: "d", passed: false })])).toBe(false);
  // An optional check reports; it does not fail the attempt. A skipped one decides nothing.
  expect(passed([check({}), check({ name: "d", passed: false, optional: true })])).toBe(true);
  expect(passed([check({ skipped: true })])).toBe(false);
  expect(failureDetail([check({ name: "types", passed: false, detail: "TS2339" })])).toContain("[types]");
  expect(driftOf([check({ kind: "drift", passed: false, detail: "3 new contract findings" })])).toBe(3);
  // Optional drift reports without gating: sgx-finish retries on any drift it is handed.
  expect(driftOf([check({ kind: "drift", passed: false, optional: true, detail: "6 new contract findings" })])).toBe(0);
});

test("a command check runs in the worktree and keeps the tail of what failed", async () => {
  const root = repoDir();
  const ok = await runCommand(root, "echo hello");
  expect(ok.passed).toBe(true);
  const bad = await runCommand(root, "ls /definitely/not/here");
  expect(bad.passed).toBe(false);
  expect(bad.detail).toContain("/definitely/not/here");

  const outcomes = await runChecks([{ name: "echo", kind: "command", run: "echo hi" }], {
    graph: null as never,
    dir: root,
    tests: [],
    commands: null,
    driftBefore: 0,
  });
  expect(outcomes[0]?.passed).toBe(true);

  // A greenfield worktree is not what the graph indexes, so drift is skipped rather than measured
  // against the host repository's working tree.
  const green = await runChecks([{ name: "drift", kind: "drift" }], { graph: null as never, dir: root, tests: [], commands: null, driftBefore: 0, greenfield: true });
  expect(green[0]?.skipped).toBe(true);
});

test("a plan is checked before it is run: ids, kinds, dependencies and cycles", () => {
  const ok = validatePlan({
    tasks: [
      { id: "t1", title: "schema", kind: "feature", brief: "write the schema", files: ["src/schema.ts"] },
      { id: "t2", title: "api", kind: "feature", brief: "write the api", files: ["src/api.ts"], deps: ["t1"] },
    ],
  });
  expect(ok.map((t) => t.id)).toEqual(["t1", "t2"]);
  expect(topoOrder([ok[1]!, ok[0]!]).map((t) => t.id)).toEqual(["t1", "t2"]);

  const task = { id: "t1", title: "x", kind: "feature", brief: "b", files: ["a.ts"] };
  expect(() => validatePlan({ tasks: [] })).toThrow(/no tasks/);
  expect(() => validatePlan({ tasks: [task, task] })).toThrow(/share the id/);
  expect(() => validatePlan({ tasks: [{ ...task, kind: "poem" }] })).toThrow(/must be one of/);
  expect(() => validatePlan({ tasks: [{ ...task, files: [], target: "" }] })).toThrow(/neither a target symbol nor the files/);
  expect(() => validatePlan({ tasks: [{ ...task, deps: ["nope"] }] })).toThrow(/is not in the plan/);
  expect(() => validatePlan({ tasks: [{ ...task, deps: ["t2"] }, { ...task, id: "t2", deps: ["t1"] }] })).toThrow(PlanError);
});

test.each(OWNER_EXAMPLES.map((e) => [e.name, e] as const))("sgx-owner: %s", async (_name, example) => {
  const policy = await ownerPolicy();
  const built = policy.buildState(example.input as unknown as JSONValue);
  const decision = policy.decide(example.answers, { facts: built.facts, state: built.state });
  expect({ action: decision.action, target: decision.target }).toEqual(example.expect);
});

test("sgx-owner keeps its counts out of what is sent", async () => {
  const policy = await ownerPolicy();
  const { state } = policy.buildState(OWNER_EXAMPLES[0]!.input as unknown as JSONValue);
  expect(Object.keys(state as Record<string, unknown>).sort()).toEqual(["brief", "question", "task"]);
});

test("settings layer: global, then the project's committed file, then this machine's local one", () => {
  const home = repoDir();
  const root = repoDir();
  mkdirSync(join(home, ".sgx"), { recursive: true });
  mkdirSync(join(root, ".sgx"), { recursive: true });

  // Global: my preferences, for every repository.
  writeFileSync(join(home, ".sgx/harness.json"), JSON.stringify({ parallel: 4, agents: { worker: { provider: "fx" }, review: { provider: "claude" } } }));
  expect(loadConfig(root, {}, { home }).parallel).toBe(4);
  expect(loadConfig(root, {}, { home }).agents.worker?.provider).toBe("fx");

  // Project: committed, so it is the team's — `.sgx/` is gitignored whole and cannot be.
  writeFileSync(join(root, "sgx.harness.json"), JSON.stringify({ attempts: 2, agents: { worker: { model: "opus" } }, checks: [{ kind: "tests" }] }));
  const withProject = loadConfig(root, {}, { home });
  expect(withProject.attempts).toBe(2);
  expect(withProject.parallel).toBe(4);
  // Objects merge key by key: the project set a model, the global's provider survives.
  expect(withProject.agents.worker).toEqual({ provider: "fx", model: "opus" });
  // A list is replaced whole: half a check list from each file is a pipeline nobody wrote.
  expect(withProject.checks.map((c) => c.name)).toEqual(["tests"]);

  // Local: this machine only, and nearest wins.
  writeFileSync(join(root, ".sgx/harness.json"), JSON.stringify({ parallel: 1, human: "gates" }));
  const local = loadConfig(root, {}, { home });
  expect([local.parallel, local.human, local.attempts]).toEqual([1, "gates", 2]);

  // Every layer's keys count as configured, so a preset may not overwrite any of them.
  expect([...configuredKeys(root, { home })].sort()).toEqual(["agents", "attempts", "checks", "human", "parallel"]);
  // `--no-global` leaves my preferences out of a run that must depend on the repository alone.
  expect(loadConfig(root, {}, { home, global: false }).agents.worker).toEqual({ model: "opus" });
  expect(configSources(root, { home }).map((s) => s.scope)).toEqual(["global", "project", "local"]);
});

test("sgx-finish is told what the task owns, and a retry over passing checks is not framed as a failure", async () => {
  let sent = "";
  const ctx = {
    dir: repoDir(),
    task: { id: "schema", title: "the data model", kind: "feature", brief: "model it", files: ["src/db/schema.ts"] },
    checks: [{ name: "typecheck", kind: "command", passed: true, optional: false, skipped: false, detail: "tsc --noEmit", ms: 1 }],
    work: { summary: "done; src/server.ts has no routes yet", status: "done" },
    run: { attempt: 1 },
    config: { attempts: 3 },
    previous: null,
    log: () => {},
    ask: async (_policy: unknown, input: { task: string }) => {
      sent = input.task;
      return { target: "retry", reason: "work left undone", judged: { unfinished: 0.9 } };
    },
  };
  const outcome = await finishStage.run(ctx as never, {});
  expect(outcome.status).toBe("retry");
  // The judge sees the boundary, so another task's file is not "undone" work.
  expect(sent).toContain("this task owns only: src/db/schema.ts");
  // The next brief says why, instead of passing check output off as a failure report.
  expect((ctx.previous as { detail: string } | null)?.detail).toBe("every check passed; not accepted because work left undone");
  // The run record keeps what was judged beside the summary it was judged on.
  expect((ctx.run as { finishes?: unknown[] }).finishes).toEqual([{ attempt: 1, summary: "done; src/server.ts has no routes yet", target: "retry", reason: "work left undone", judged: { unfinished: 0.9 } }]);
});
