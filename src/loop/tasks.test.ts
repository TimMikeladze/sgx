import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JSONValue, QuestionSchema } from "jevlang";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import type { Asker } from "./jev.ts";
import { main } from "../cli.ts";
import { renderTasks } from "./render.ts";
import { groupsOf, parseTasks, runTasks, type TasksResult } from "./tasks.ts";
import type { WorkResult } from "./worker.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A judge that says nothing is outward, nothing is vague, and nothing was left undone. */
const calm: Asker = {
  kind: "test",
  async ask(_state: JSONValue, questions: Record<string, QuestionSchema>) {
    const answers: Record<string, JSONValue> = {};
    for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: 0.05 };
    return { answers, model: "test-judge", requestId: null, usage: null };
  },
};

/** Two independent defects, each with a test of its own, and two in one file. */
async function twoDefects(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await makeTempRepo("sgx-tasks-");
  cleanups.push(() => repo.cleanup());
  await repo.write("package.json", JSON.stringify({ name: "fixture", scripts: { test: "bun test" } }));
  await repo.write("src/answer.ts", "export function answer(): number {\n  return 41;\n}\n");
  await repo.write("src/greet.ts", "export function greet(): string {\n  return \"hi\";\n}\n");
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

/** The file the brief's first line names: `Fix this defect in <path>.` */
const briefFile = (brief: string): string => brief.split("\n")[0]!.replace(/^Fix this defect in /, "").replace(/\.$/, "").trim();

/** A worker that applies the one edit registered for the file the brief is about. */
const editor = (edits: Record<string, [string, string]>) => async (brief: string, dir: string): Promise<WorkResult> => {
  const file = briefFile(brief);
  const edit = edits[file];
  if (!edit) return { summary: `nothing to do in ${file}`, changed: [], status: "blocked", provider: "test", model: "test", cost: null, usage: null };
  const path = join(dir, file);
  writeFileSync(path, readFileSync(path, "utf8").replace(edit[0], edit[1]));
  return { summary: `changed ${file}`, changed: [file], status: "done", provider: "test", model: "test", cost: { mode: "reported-usd", usd: 0.01 } as unknown as JSONValue, usage: null };
};

test("a task line is a symptom, optionally with the reference that locates it", () => {
  const tasks = parseTasks(["# a comment", "", "src/answer.ts#answer :: it returns 41", "greet says hi, not hello"].join("\n"));
  expect(tasks).toEqual([
    { symptom: "it returns 41", target: "src/answer.ts#answer" },
    { symptom: "greet says hi, not hello" },
  ]);
});

test("tasks that share a file are one group; disjoint ones are not — and overlap is transitive", () => {
  const { overlaps, groups } = groupsOf([["a.ts", "a.test.ts"], ["b.ts"], ["b.ts", "c.ts"], ["d.ts"]]);
  expect(overlaps[1]).toEqual([2]);
  expect(groups).toEqual([[0], [1, 2], [3]]);
});

test("two disjoint tasks run in parallel and each lands one commit on a branch of its own", async () => {
  const { repo, graph } = await twoDefects();
  const head = await repo.git("rev-parse", "HEAD");
  const result = await runTasks(
    graph,
    repo.root,
    [
      { symptom: "answer returns 41", target: "src/answer.ts#answer" },
      { symptom: "greet says hi", target: "src/greet.ts#greet" },
    ],
    {
      asker: calm,
      memoryJournal: true,
      attempts: 1,
      work: editor({ "src/answer.ts": ["41", "42"], "src/greet.ts": ['"hi"', '"hello"'] }),
    },
  );

  expect(result.groups).toHaveLength(2);
  expect(result.plan[0]?.overlaps).toEqual([]);
  expect(result.accepted).toBe(2);
  expect(result.branches).toHaveLength(2);
  // The repository is exactly where it was; the work is on branches nobody merged.
  expect(await repo.git("rev-parse", "HEAD")).toBe(head);
  expect((await repo.git("status", "--porcelain")).trim()).toBe("");
  for (const branch of result.branches) expect((await repo.git("rev-list", "--count", `HEAD..${branch}`)).trim()).toBe("1");
  expect((await repo.git("worktree", "list")).trim().split("\n")).toHaveLength(1);
});

test("two tasks in one file are serialized, and the second is cut from the first's branch", async () => {
  const { repo, graph } = await twoDefects();
  await repo.write("src/pair.ts", "export function one(): number {\n  return 0;\n}\n\nexport function two(): number {\n  return 0;\n}\n");
  await repo.write(
    "tests/pair.test.ts",
    'import { expect, test } from "bun:test";\nimport { one, two } from "../src/pair.ts";\n\ntest("one is 1", () => {\n  expect(one()).toBe(1);\n});\n\ntest("two is 2", () => {\n  expect(two()).toBe(2);\n});\n',
  );
  await repo.commit("pair", "2024-01-02T00:00:00Z");
  await indexRepo(graph);

  const bases: string[] = [];
  const result = await runTasks(
    graph,
    repo.root,
    [
      { symptom: "one returns 0", target: "src/pair.ts#one" },
      { symptom: "two returns 0", target: "src/pair.ts#two" },
    ],
    {
      asker: calm,
      memoryJournal: true,
      attempts: 1,
      // The two defects share one test file, so the first task's branch cannot make it pass on its
      // own. Verification is stubbed here because what is under test is the schedule, not the
      // checks — `fix.test.ts` covers those.
      verify: async () => ({ passed: true, detail: "checked" }),
      work: async (brief, dir) => {
        const path = join(dir, "src/pair.ts");
        const before = readFileSync(path, "utf8");
        bases.push(before);
        const symptom = brief.split("## Symptom")[1] ?? "";
        const after = symptom.includes("one returns 0")
          ? before.replace("function one(): number {\n  return 0;", "function one(): number {\n  return 1;")
          : before.replace("function two(): number {\n  return 0;", "function two(): number {\n  return 2;");
        writeFileSync(path, after);
        return { summary: "changed pair.ts", changed: ["src/pair.ts"], status: "done" as const, provider: "test", model: "test", cost: null, usage: null };
      },
    },
  );

  // One group: the two symbols share a file, so nothing about them may run at the same time.
  expect(result.groups).toEqual([[0, 1]]);
  expect(result.plan[0]?.overlaps).toEqual([1]);
  expect(result.accepted).toBe(2);
  // The second worker started from the first's work, not from HEAD.
  expect(bases[1]).toContain("return 1;");
  const last = result.results[1]!.branch!;
  expect((await repo.git("rev-list", "--count", `HEAD..${last}`)).trim()).toBe("2");
  expect(await repo.git("show", `${last}:src/pair.ts`)).toContain("return 2;");
});

test("the schedule is reported before the work: groups, footprints, and what overlaps what", () => {
  const result: TasksResult = {
    plan: [
      { index: 0, task: { symptom: "margin returns 1 for a single candidate" }, target: { handle: "@a", qualname: "margin", path: "src/loop/bisect.ts", line: 148 }, footprint: ["src/loop/bisect.ts", "src/loop/bisect.test.ts"], overlaps: [1], group: 0, reason: null },
      { index: 1, task: { symptom: "normalize does not sum to 1" }, target: { handle: "@b", qualname: "normalize", path: "src/loop/bisect.ts", line: 57 }, footprint: ["src/loop/bisect.ts"], overlaps: [0], group: 0, reason: null },
      { index: 2, task: { symptom: "nothing matches this" }, target: null, footprint: [], overlaps: [], group: 1, reason: "the hunt did not settle on one symbol" },
    ],
    groups: [[0, 1]],
    results: [
      { branch: "sgx/fix-a", decision: { action: "assign", target: "accept", reason: null }, attempts: [{}] } as unknown as TasksResult["results"][number],
      null,
      null,
    ],
    maxParallel: 2,
    accepted: 1,
    branches: ["sgx/fix-a"],
    requests: 3,
  };
  const text = renderTasks(result);
  expect(text).toContain("3 tasks in 1 group");
  expect(text).toContain("2 files in its footprint · overlaps #2");
  expect(text).toContain("the hunt did not settle on one symbol");
  expect(text).toContain("git merge sgx/fix-a");
});

test("sgx loop tasks: a missing file is misuse, and --help explains the subcommands", async () => {
  const out: string[] = [];
  expect(await main(["loop", "tasks"], (t) => out.push(t))).toBe(2);
  expect(await main(["loop", "tasks", "/nonexistent/tasks.txt"], (t) => out.push(t))).toBe(2);
  // `--help` is the CLI's own; `sgx loop` with nothing to do prints the command's usage.
  expect(await main(["loop"], (t) => out.push(t))).toBe(2);
  expect(out.join("\n")).toContain("sgx loop tasks <file|->");
  expect(out.join("\n")).toContain("sgx loop doctor");
});
