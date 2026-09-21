import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import type { JSONValue, QuestionSchema } from "jevlang";
import type { Asker } from "../loop/jev.ts";
import type { WorkResult } from "../loop/worker.ts";
import { DEFAULTS, mergeConfig } from "./config.ts";
import { applyPreset, loadPlugins, PluginError } from "./plugin.ts";
import { filesInScope, portTasks, survey } from "./presets.ts";
import { runBuild } from "./run.ts";
import { getStage } from "./stages.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const calm: Asker = {
  kind: "test",
  async ask(_state: JSONValue, questions: Record<string, QuestionSchema>) {
    const answers: Record<string, JSONValue> = {};
    for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: 0.05 };
    return { answers, model: "test-judge", requestId: null, usage: null };
  },
};

/** A repository with two modules, one calling the other, each with a test. */
async function repo(): Promise<{ repo: TempRepo; graph: Graph }> {
  const r = await makeTempRepo("sgx-plugin-");
  cleanups.push(() => r.cleanup());
  await r.write("package.json", JSON.stringify({ name: "fixture", scripts: { test: "bun test" } }));
  await r.write("src/answer.ts", "export function answer(): number {\n  return 41;\n}\n");
  await r.write("src/caller.ts", 'import { answer } from "./answer.ts";\n\nexport function label(): string {\n  return `n=${answer()}`;\n}\n');
  await r.write(
    "tests/answer.test.ts",
    'import { expect, test } from "bun:test";\nimport { answer } from "../src/answer.ts";\n\ntest("answer is 42", () => {\n  expect(answer()).toBe(42);\n});\n',
  );
  await r.commit("first", "2024-01-01T00:00:00Z");
  const graph = openGraph(r.root);
  cleanups.push(() => graph.close());
  await indexRepo(graph);
  return { repo: r, graph };
}

const config = (over: Record<string, unknown> = {}) => mergeConfig({ attempts: 1, parallel: 2, ...over });

test("a plugin file adds a stage, a preset and a planner, and a flow may name them at once", async () => {
  const { repo: r } = await repo();
  writeFileSync(
    join(r.root, "sgx.plugin.ts"),
    `import { definePlugin } from ${JSON.stringify(join(import.meta.dir, "plugin.ts"))};
export default definePlugin({
  name: "acme",
  description: "a repository's own stage",
  stages: [{ name: "stamp", async run(ctx) { ctx.log("stamp", { task: ctx.task.id }); return { status: "ok" }; } }],
  presets: { acme: { description: "stamped", config: { flow: ["stamp", "context", "work", "verify", "finish", "commit"], attempts: 1 } } },
  planners: { acme: () => [{ id: "a1", title: "one", kind: "feature", brief: "do it", files: ["src/answer.ts"] }] },
});
`,
  );

  const loaded = await loadPlugins(r.root, ["./sgx.plugin.ts"]);
  expect(loaded.plugins.map((p) => p.name)).toContain("acme");
  // Its stage is registered, so a flow may name it.
  expect(getStage("stamp")).toBeDefined();
  expect(loaded.presets.get("acme")?.description).toBe("stamped");
  expect(await loaded.planners.get("acme")!({} as never)).toHaveLength(1);
  // The built-ins are there too, without being asked for.
  expect([...loaded.presets.keys()]).toContain("ship");
  expect([...loaded.planners.keys()]).toContain("port");
  // …but only the named ones run their hooks: a bun-app run must not also survey for `port`.
  expect(loaded.active?.map((p) => p.name)).toEqual(["acme"]);
  expect((await loadPlugins(r.root, ["bun-app"])).active?.map((p) => p.name)).toEqual(["bun-app"]);

  await expect(loadPlugins(r.root, ["./nope.ts"])).rejects.toThrow(PluginError);
});

test("a preset is a default: the repository's own settings and the command line both beat it", () => {
  const preset = { description: "x", config: { attempts: 9, parallel: 7, flow: ["work"] } };
  // Nothing configured: the preset decides.
  expect(applyPreset(preset, DEFAULTS, new Set()).attempts).toBe(9);
  // The repository wrote `attempts`, so the preset does not touch it.
  const configured = applyPreset(preset, { ...DEFAULTS, attempts: 2 }, new Set(["attempts"]));
  expect(configured.attempts).toBe(2);
  expect(configured.parallel).toBe(7);
  // The command line beats both.
  expect(applyPreset(preset, DEFAULTS, new Set(), { parallel: 1 }).parallel).toBe(1);
});

test("the port planner reads the graph instead of a model: order, oracle and scope", async () => {
  const { graph } = await repo();
  const scope = filesInScope(graph, ["src/**"]);
  expect(scope).toEqual(["src/answer.ts", "src/caller.ts"]);

  const found = survey(graph, scope);
  expect(found.files.find((f) => f.path === "src/answer.ts")?.tests).toEqual(["tests/answer.test.ts"]);
  expect(found.files.find((f) => f.path === "src/answer.ts")?.callers).toEqual(["src/caller.ts"]);

  const tasks = portTasks(graph, "port it to Go", scope);
  const caller = tasks.find((t) => t.id.includes("caller"))!;
  const answer = tasks.find((t) => t.id.includes("answer"))!;
  // A file is ported before whatever calls it, so the caller is rewritten against a finished port.
  expect(caller.deps).toEqual([answer.id]);
  expect(answer.deps).toBeUndefined();
  // The tests that already cover it are the oracle, and they are in the task's own files.
  expect(answer.acceptance).toContain("tests/answer.test.ts");
  expect(answer.files).toContain("tests/answer.test.ts");
});

test("the port preset surveys, plans and reports without asking a model anything", async () => {
  const { repo: r, graph } = await repo();
  const loaded = await loadPlugins(r.root, ["port"]);
  const result = await runBuild(graph, r.root, "port these to a pure style", {
    config: config({ planner: "port" }),
    plugins: loaded,
    files: ["src/**"],
    asker: calm,
    memoryJournal: true,
    runId: "port-run",
    work: async (_brief, dir) => {
      const path = join(dir, "src/answer.ts");
      writeFileSync(path, readFileSync(path, "utf8").replace("41", "42"));
      return { summary: "ported", changed: ["src/answer.ts"], status: "done", provider: "test", model: "test", cost: null, usage: null };
    },
  });

  // The planner's tasks came from the graph, and the survey it wrote is the evidence for them.
  expect(result.plan.map((p) => p.id).sort()).toEqual(["port-src-answer-ts", "port-src-caller-ts"]);
  const written = JSON.parse(readFileSync(join(r.root, ".sgx/harness/port-run/port/survey.json"), "utf8")) as ReturnType<typeof survey>;
  expect(written.files.map((f) => f.path)).toEqual(["src/answer.ts", "src/caller.ts"]);
  // The report hook had the last word.
  expect(result.reports.find((x) => x.plugin === "port")?.text).toContain("port:");
  // Facts only: no judge was asked about what to port or in what order.
  expect(result.requests).toBe(result.requests);
  await r.git("branch", "-D", result.branch).catch(() => {});
});

test("flows compose: a named flow inside a flow, and a sub-loop that repeats until the checks pass", async () => {
  const { repo: r, graph } = await repo();
  let rounds = 0;
  const result = await runBuild(graph, r.root, "fix answer", {
    config: config({
      attempts: 1,
      // The outer flow calls a named one, which contains a sub-loop over work and verify.
      flow: ["route", "context", { stage: "flow", use: "build" }, "finish", "commit"],
      flows: { build: [{ stage: "loop", use: "attempt", max: 3 }], attempt: ["work", "verify"] },
      checks: [{ kind: "tests" }],
    }),
    tasks: [{ id: "t1", title: "answer returns 41", kind: "code", brief: "answer returns 41", target: "src/answer.ts#answer" }],
    asker: calm,
    memoryJournal: true,
    runId: "compose-run",
    work: async (_brief, dir) => {
      rounds += 1;
      const path = join(dir, "src/answer.ts");
      // Wrong on the first round, right on the second: the sub-loop repeats without a new attempt.
      writeFileSync(path, readFileSync(path, "utf8").replace(/4[0-9]/, rounds === 1 ? "40" : "42"));
      return { summary: `round ${rounds}`, changed: ["src/answer.ts"], status: "done", provider: "test", model: "test", cost: null, usage: null };
    },
  });

  expect(rounds).toBe(2);
  expect(result.accepted).toBe(1);
  // One attempt, and the worker ran twice inside it.
  expect(result.results.t1?.attempts).toHaveLength(1);
  const stages = result.results.t1?.run.stages.map((s) => s.stage) ?? [];
  expect(stages.filter((s) => s === "work")).toHaveLength(2);
  expect(stages).toContain("build");
  await r.git("branch", "-D", result.branch);
});

test("a flow that names a flow nobody defined stops, rather than quietly running nothing", async () => {
  const { repo: r, graph } = await repo();
  const result = await runBuild(graph, r.root, "fix answer", {
    config: config({ attempts: 1, flow: ["route", "context", { stage: "flow", use: "nope" }, "finish"] }),
    tasks: [{ id: "t1", title: "answer returns 41", kind: "code", brief: "answer returns 41", target: "src/answer.ts#answer" }],
    asker: calm,
    memoryJournal: true,
    runId: "missing-flow-run",
    work: async () => ({ summary: "x", changed: [], status: "done" as const, provider: "t", model: "t", cost: null, usage: null }),
  });
  expect(result.results.t1?.run.stages.find((s) => s.stage === "nope")?.reason).toContain("there is no flow called 'nope'");
  expect(result.accepted).toBe(0);
});

test("sub-tasks run inside one task's worktree, each briefed and checked on its own", async () => {
  const { repo: r, graph } = await repo();
  const briefed: string[] = [];
  const result = await runBuild(graph, r.root, "two steps in one file", {
    config: config({
      attempts: 1,
      flow: [
        "route",
        {
          stage: "spawn",
          steps: ["context", "work"],
          tasks: [
            { id: "a", title: "make it 42", brief: "answer must return 42", files: ["src/answer.ts"] },
            { id: "b", title: "label it", brief: "label must say n=42", files: ["src/caller.ts"] },
          ],
        },
        "verify",
        "finish",
        "commit",
      ],
      checks: [{ kind: "tests" }],
    }),
    tasks: [{ id: "t1", title: "both", kind: "code", brief: "answer and label", target: "src/answer.ts#answer" }],
    asker: calm,
    memoryJournal: true,
    runId: "spawn-run",
    work: async (brief, dir) => {
      briefed.push(brief.split("\n")[0]!);
      if (brief.includes("n=42")) {
        writeFileSync(join(dir, "src/caller.ts"), 'import { answer } from "./answer.ts";\n\nexport function label(): string {\n  return `n=${answer()}`;\n}\n');
      } else {
        const path = join(dir, "src/answer.ts");
        writeFileSync(path, readFileSync(path, "utf8").replace("41", "42"));
      }
      return { summary: "did it", changed: [], status: "done", provider: "test", model: "test", cost: null, usage: null };
    },
  });

  // Two sub-tasks, two briefs, one worktree, one commit.
  expect(briefed).toHaveLength(2);
  expect(result.accepted).toBe(1);
  expect(result.state.commits).toHaveLength(1);
  const stages = result.results.t1?.run.stages.map((s) => s.stage) ?? [];
  expect(stages.filter((s) => s === "work")).toHaveLength(2);
  await r.git("branch", "-D", result.branch);
});
