import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JSONValue, QuestionSchema } from "jevlang";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import type { Asker } from "../loop/jev.ts";
import type { WorkResult } from "../loop/worker.ts";
import { mergeConfig } from "./config.ts";
import { readInbox } from "./owner.ts";
import { planSchedule, readState, runBuild } from "./run.ts";
import type { TaskSpec } from "./types.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A judge that finds nothing outward, nothing vague and nothing left undone. */
const calm: Asker = {
  kind: "test",
  async ask(_state: JSONValue, questions: Record<string, QuestionSchema>) {
    const answers: Record<string, JSONValue> = {};
    for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: 0.05 };
    return { answers, model: "test-judge", requestId: null, usage: null };
  },
};

/** Two independent defects, each covered by its own test file. */
async function repoWithDefects(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await makeTempRepo("sgx-build-");
  cleanups.push(() => repo.cleanup());
  await repo.write("package.json", JSON.stringify({ name: "fixture", scripts: { test: "bun test" } }));
  await repo.write("src/answer.ts", "export function answer(): number {\n  return 41;\n}\n");
  await repo.write("src/greet.ts", 'export function greet(): string {\n  return "hi";\n}\n');
  await repo.write(
    "tests/answer.test.ts",
    'import { expect, test } from "bun:test";\nimport { answer } from "../src/answer.ts";\n\ntest("answer is 42", () => {\n  expect(answer()).toBe(42);\n});\n',
  );
  await repo.write(
    "tests/greet.test.ts",
    'import { expect, test } from "bun:test";\nimport { greet } from "../src/greet.ts";\n\ntest("greet says hello", () => {\n  expect(greet()).toBe("hello");\n});\n',
  );
  await repo.commit("first", "2024-01-01T00:00:00Z");
  const graph = openGraph(repo.root);
  cleanups.push(() => graph.close());
  await indexRepo(graph);
  return { repo, graph };
}

const config = (over: Record<string, unknown> = {}) => mergeConfig({ attempts: 1, parallel: 2, ...over });

/** A worker that applies one registered edit, chosen by the file the brief's first line names. */
const editor = (edits: Record<string, [string, string]>) => async (brief: string, dir: string): Promise<WorkResult> => {
  const file = brief.split("\n")[0]!.replace(/^Do this work in /, "").replace(/\.$/, "").trim();
  const edit = edits[file];
  if (!edit) return { summary: `nothing to do in ${file}`, changed: [], status: "blocked", provider: "test", model: "test", cost: null, usage: null };
  const path = join(dir, file);
  writeFileSync(path, readFileSync(path, "utf8").replace(edit[0], edit[1]));
  return { summary: `changed ${file}`, changed: [file], status: "done", provider: "test", model: "test", cost: null, usage: null };
};

test("two independent tasks each land one commit, and the run branch carries both", async () => {
  const { repo, graph } = await repoWithDefects();
  const head = (await repo.git("rev-parse", "HEAD")).trim();
  const tasks: TaskSpec[] = [
    { id: "t1", title: "answer returns 41", kind: "code", brief: "answer returns 41, it should return 42", target: "src/answer.ts#answer" },
    { id: "t2", title: "greet says hi", kind: "code", brief: "greet says hi, it should say hello", target: "src/greet.ts#greet" },
  ];
  const result = await runBuild(graph, repo.root, "fix both defects", {
    config: config(),
    tasks,
    asker: calm,
    memoryJournal: true,
    runId: "test-run",
    // Serial, so the two commits land in a known order on the run branch.
    work: editor({ "src/answer.ts": ["41", "42"], "src/greet.ts": ['"hi"', '"hello"'] }),
  });

  expect(result.accepted).toBe(2);
  expect(result.state.commits).toHaveLength(2);
  // Both tasks' commits are on the run branch — the second joined it through a merge, because the
  // two ran side by side — and the repository itself did not move.
  expect((await repo.git("rev-list", "--count", "--no-merges", `${head}..${result.branch}`)).trim()).toBe("2");
  expect(await repo.git("show", `${result.branch}:src/answer.ts`)).toContain("42");
  expect(await repo.git("show", `${result.branch}:src/greet.ts`)).toContain("hello");
  expect((await repo.git("rev-parse", "HEAD")).trim()).toBe(head);
  expect((await repo.git("status", "--porcelain")).trim()).toBe("");
  expect((await repo.git("worktree", "list")).trim().split("\n")).toHaveLength(1);
  // The run is on disk and says it is done.
  expect(readState(repo.root, "test-run")?.done).toBe(true);
  await repo.git("branch", "-D", result.branch);
});

test("a dependency serializes two tasks, and the second sees the first's work", async () => {
  const { repo, graph } = await repoWithDefects();
  const seen: string[] = [];
  const tasks: TaskSpec[] = [
    { id: "t1", title: "answer returns 41", kind: "code", brief: "answer returns 41, it should return 42", target: "src/answer.ts#answer" },
    { id: "t2", title: "greet says hi", kind: "code", brief: "greet says hi, it should say hello", target: "src/greet.ts#greet", deps: ["t1"] },
  ];
  const result = await runBuild(graph, repo.root, "fix both, in order", {
    config: config(),
    tasks,
    asker: calm,
    memoryJournal: true,
    runId: "dep-run",
    work: async (brief, dir) => {
      // Every task is cut from the run branch, so a later one sees what earlier ones committed.
      seen.push(readFileSync(join(dir, "src/answer.ts"), "utf8").includes("42") ? "after-t1" : "before-t1");
      return editor({ "src/answer.ts": ["41", "42"], "src/greet.ts": ['"hi"', '"hello"'] })(brief, dir);
    },
  });

  expect(result.accepted).toBe(2);
  expect(seen).toEqual(["before-t1", "after-t1"]);
  await repo.git("branch", "-D", result.branch);
});

test("tasks that would touch the same file are scheduled one after the other", async () => {
  const { repo, graph } = await repoWithDefects();
  await repo.write("src/pair.ts", "export function one(): number {\n  return 0;\n}\n\nexport function two(): number {\n  return 0;\n}\n");
  await repo.commit("pair", "2024-01-02T00:00:00Z");
  await indexRepo(graph);
  const { plan } = await planSchedule(
    graph,
    repo.root,
    [
      { id: "a", title: "one", kind: "code", brief: "one returns 0", target: "src/pair.ts#one" },
      { id: "b", title: "two", kind: "code", brief: "two returns 0", target: "src/pair.ts#two" },
      { id: "c", title: "greet", kind: "code", brief: "greet says hi", target: "src/greet.ts#greet" },
    ],
    calm,
  );
  // Sharing a file is a fact, not a judgement: b waits for a, and c waits for neither.
  expect(plan.find((p) => p.id === "b")?.blockedBy).toEqual(["a"]);
  expect(plan.find((p) => p.id === "c")?.blockedBy).toEqual([]);
});

test("a task with no symbol yet is ordinary work: it declares its files and its own test", async () => {
  const { repo, graph } = await repoWithDefects();
  const result = await runBuild(graph, repo.root, "add a slug helper", {
    config: config(),
    tasks: [
      {
        id: "t1",
        title: "add slug()",
        kind: "feature",
        brief: "add a slug() that lowercases and replaces spaces with dashes",
        files: ["src/slug.ts", "tests/slug.test.ts"],
        acceptance: "slug('Hello World') is 'hello-world'",
      },
    ],
    asker: calm,
    memoryJournal: true,
    runId: "feature-run",
    work: async (_brief, dir) => {
      writeFileSync(join(dir, "src/slug.ts"), 'export function slug(s: string): string {\n  return s.toLowerCase().replaceAll(" ", "-");\n}\n');
      writeFileSync(
        join(dir, "tests/slug.test.ts"),
        'import { expect, test } from "bun:test";\nimport { slug } from "../src/slug.ts";\n\ntest("slug", () => {\n  expect(slug("Hello World")).toBe("hello-world");\n});\n',
      );
      return { summary: "added slug and its test", changed: ["src/slug.ts", "tests/slug.test.ts"], status: "done", provider: "test", model: "test", cost: null, usage: null };
    },
  });

  expect(result.state.runs.t1?.reason ?? "").toBe("");
  expect(result.accepted).toBe(1);
  // The test the task declared is what verified it — there was nothing else to cover new code.
  expect(result.results.t1?.facts?.tests).toContain("tests/slug.test.ts");
  expect(await repo.git("show", `${result.branch}:src/slug.ts`)).toContain("toLowerCase");
  await repo.git("branch", "-D", result.branch);
});

test("a custom flow runs the repository's own stages, and a failing command stage retries", async () => {
  const { repo, graph } = await repoWithDefects();
  let attempts = 0;
  const result = await runBuild(graph, repo.root, "fix answer", {
    config: config({
      attempts: 2,
      // `hunt` is not in this flow, and a command stage is: the flow is the repository's to write.
      flow: ["route", "context", "work", { stage: "command", name: "guard", run: "ls src/answer.ts" }, "verify", "finish", "commit"],
      checks: [{ kind: "tests" }],
    }),
    tasks: [{ id: "t1", title: "answer returns 41", kind: "code", brief: "answer returns 41, it should return 42", target: "src/answer.ts#answer" }],
    asker: calm,
    memoryJournal: true,
    runId: "flow-run",
    work: async (_brief, dir) => {
      attempts += 1;
      const path = join(dir, "src/answer.ts");
      // The first attempt is wrong, so the checks fail and the flow runs again.
      writeFileSync(path, readFileSync(path, "utf8").replace(/4[0-9]/, attempts === 1 ? "40" : "42"));
      return { summary: "adjusted it", changed: ["src/answer.ts"], status: "done", provider: "test", model: "test", cost: null, usage: null };
    },
  });

  expect(attempts).toBe(2);
  expect(result.accepted).toBe(1);
  const stages = result.results.t1?.run.stages.map((s) => s.stage) ?? [];
  expect(stages).toContain("guard");
  expect(stages).not.toContain("hunt");
  await repo.git("branch", "-D", result.branch);
});

test("a question nobody can answer waits in the inbox, and the run keeps its other work", async () => {
  const { repo, graph } = await repoWithDefects();
  const result = await runBuild(graph, repo.root, "fix both", {
    config: config(),
    tasks: [
      { id: "t1", title: "answer returns 41", kind: "code", brief: "answer returns 41", target: "src/answer.ts#answer" },
      { id: "t2", title: "greet says hi", kind: "code", brief: "greet says hi", target: "src/greet.ts#greet" },
    ],
    asker: calm,
    memoryJournal: true,
    runId: "inbox-run",
    work: async (brief, dir) => {
      if (brief.includes("greet")) {
        return { summary: "should it say hello or hey?", changed: [], status: "needs-input", provider: "test", model: "test", cost: null, usage: null };
      }
      return editor({ "src/answer.ts": ["41", "42"] })(brief, dir);
    },
  });

  expect(result.accepted).toBe(1);
  expect(result.waiting).toBe(1);
  const inbox = readInbox(repo.root, "inbox-run");
  expect(inbox.some((e) => e.status === "open" && e.question.includes("hello or hey"))).toBe(true);
  // The accepted task still landed: one task waiting does not stop the run.
  expect(await repo.git("show", `${result.branch}:src/answer.ts`)).toContain("42");
  await repo.git("branch", "-D", result.branch);
});

test("a resumed run skips what it already accepted and finishes the rest", async () => {
  const { repo, graph } = await repoWithDefects();
  const tasks: TaskSpec[] = [
    { id: "t1", title: "answer returns 41", kind: "code", brief: "answer returns 41", target: "src/answer.ts#answer" },
    { id: "t2", title: "greet says hi", kind: "code", brief: "greet says hi", target: "src/greet.ts#greet" },
  ];
  const first = await runBuild(graph, repo.root, "fix both", {
    config: config(),
    tasks,
    asker: calm,
    memoryJournal: true,
    runId: "resume-run",
    work: async (brief, dir) => (brief.includes("greet") ? { summary: "could not", changed: [], status: "blocked" as const, provider: "test", model: "test", cost: null, usage: null } : editor({ "src/answer.ts": ["41", "42"] })(brief, dir)),
  });
  expect(first.accepted).toBe(1);

  const touched: string[] = [];
  const second = await runBuild(graph, repo.root, "fix both", {
    config: config(),
    asker: calm,
    memoryJournal: true,
    resume: "resume-run",
    work: async (brief, dir) => {
      touched.push(brief.includes("greet") ? "t2" : "t1");
      return editor({ "src/greet.ts": ['"hi"', '"hello"'] })(brief, dir);
    },
  });

  // The accepted task is not paid for again; the failed one runs.
  expect(touched).toEqual(["t2"]);
  // Both tasks are accepted now: the run's state carries the one that was accepted before.
  expect(second.accepted).toBe(2);
  expect(second.state.runs.t1?.status).toBe("accepted");
  expect(second.state.done).toBe(true);
  await repo.git("branch", "-D", second.branch);
});

test("--plan schedules and calls no worker", async () => {
  const { repo, graph } = await repoWithDefects();
  let called = false;
  const result = await runBuild(graph, repo.root, "fix answer", {
    config: config(),
    tasks: [{ id: "t1", title: "answer returns 41", kind: "code", brief: "answer returns 41", target: "src/answer.ts#answer" }],
    asker: calm,
    planOnly: true,
    runId: "plan-run",
    work: async () => {
      called = true;
      throw new Error("should not run");
    },
  });
  expect(called).toBe(false);
  expect(result.plan[0]?.target?.qualname).toBe("answer");
  expect(result.plan[0]?.footprint).toContain("src/answer.ts");
  expect((await repo.git("branch", "--list", "sgx/*")).trim()).toBe("");
});

test("a planned brief becomes a checked task graph, and a bad plan is refused", async () => {
  const { repo, graph } = await repoWithDefects();
  const result = await runBuild(graph, repo.root, "fix the answer", {
    config: config(),
    asker: calm,
    planOnly: true,
    runId: "planner-run",
    plan: async (prompt) => {
      // The planner is given the brief and what the graph holds near it.
      expect(prompt).toContain("fix the answer");
      expect(prompt).toContain("src/answer.ts");
      return { tasks: [{ id: "p1", title: "fix answer", kind: "code", brief: "answer returns 41", target: "src/answer.ts#answer" }] } as unknown as JSONValue;
    },
  });
  expect(result.plan.map((p) => p.id)).toEqual(["p1"]);
  expect(result.plan[0]?.target?.qualname).toBe("answer");

  await expect(
    runBuild(graph, repo.root, "fix the answer", {
      config: config(),
      asker: calm,
      planOnly: true,
      runId: "bad-plan-run",
      plan: async () => ({ tasks: [{ id: "p1", title: "x", kind: "code", brief: "b", deps: ["nope"], target: "src/answer.ts#answer" }] }) as unknown as JSONValue,
    }),
  ).rejects.toThrow(/is not in the plan/);
});
