import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JSONValue, QuestionSchema } from "@jev/core";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import { briefFor, fix } from "./fix.ts";
import type { Asker } from "./jev.ts";
import { EXAMPLES as FINISH_EXAMPLES, finishPolicy } from "./policies/finish.ts";
import { EXAMPLES as ROUTE_EXAMPLES, routePolicy } from "./policies/route.ts";
import type { WorkResult } from "./worker.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A repository with one broken function and a test that covers it. */
async function brokenRepo(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await makeTempRepo("sgx-fix-");
  cleanups.push(() => repo.cleanup());
  await repo.write("package.json", JSON.stringify({ name: "fixture", scripts: { test: "bun test" } }));
  await repo.write("src/answer.ts", "export function answer(): number {\n  return 41;\n}\n");
  await repo.write(
    "tests/answer.test.ts",
    'import { expect, test } from "bun:test";\nimport { answer } from "../src/answer.ts";\n\ntest("answer is 42", () => {\n  expect(answer()).toBe(42);\n});\n',
  );
  await repo.commit("first", "2024-01-01T00:00:00Z");
  const graph = openGraph(repo.root);
  cleanups.push(() => graph.close());
  await indexRepo(graph);
  return { repo, graph };
}

/** A judge that says nothing is outward, nothing is vague, and nothing was left undone. */
const calm: Asker = {
  kind: "test",
  async ask(_state: JSONValue, questions: Record<string, QuestionSchema>) {
    const answers: Record<string, JSONValue> = {};
    for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: 0.05 };
    return { answers, model: "test-judge", requestId: null, usage: null };
  },
};

const worker = (edit: (dir: string) => void, over: Partial<WorkResult> = {}) => async (_brief: string, dir: string): Promise<WorkResult> => {
  edit(dir);
  return { summary: "changed the constant", changed: ["src/answer.ts"], status: "done", provider: "test", model: "test", cost: null, usage: null, ...over };
};

const fixAnswer = (dir: string) => {
  const path = join(dir, "src/answer.ts");
  writeFileSync(path, readFileSync(path, "utf8").replace("41", "42"));
};

test("a worker's fix is verified by the loop, committed on its own branch, and the working tree is untouched", async () => {
  const { repo, graph } = await brokenRepo();
  const head = await repo.git("rev-parse", "HEAD");
  const result = await fix(graph, repo.root, "answer.test.ts fails: expected 42, received 41", {
    target: "src/answer.ts#answer",
    asker: calm,
    memoryJournal: true,
    work: worker(fixAnswer),
  });

  expect(result.route.target).toBe("light");
  expect(result.decision.target).toBe("accept");
  expect(result.attempts).toHaveLength(1);
  expect(result.attempts[0]?.passed).toBe(true);
  expect(result.branch).toMatch(/^sgx\/fix-/);
  expect(result.diffstat).toContain("src/answer.ts");

  // The repository is exactly where it was: the work is on a branch, merged by a person.
  expect(await repo.git("rev-parse", "HEAD")).toBe(head);
  expect((await repo.git("status", "--porcelain")).trim()).toBe("");
  expect(readFileSync(join(repo.root, "src/answer.ts"), "utf8")).toContain("41");
  // The branch is real, and it has the fix on it.
  expect(await repo.git("show", `${result.branch}:src/answer.ts`)).toContain("42");
  // No worktree is left behind.
  expect((await repo.git("worktree", "list")).trim().split("\n")).toHaveLength(1);
});

test("a worker that did not fix it is retried with what the checks said, then given up on", async () => {
  const { repo, graph } = await brokenRepo();
  const briefs: string[] = [];
  const result = await fix(graph, repo.root, "answer is wrong", {
    target: "src/answer.ts#answer",
    asker: calm,
    memoryJournal: true,
    attempts: 2,
    work: async (brief, dir) => {
      briefs.push(brief);
      // A change that is not a fix: the test still fails.
      writeFileSync(join(dir, "src/answer.ts"), readFileSync(join(dir, "src/answer.ts"), "utf8").replace(/4[12]/, "40"));
      return { summary: "adjusted it", changed: ["src/answer.ts"], status: "done", provider: "test", model: "test", cost: null, usage: null };
    },
  });
  expect(result.attempts).toHaveLength(2);
  expect(result.attempts[0]?.finish.target).toBe("retry");
  expect(result.decision.target).toBe("give-up");
  expect(result.branch).toBeNull();
  // The second brief carries the first attempt's failure, which is what `retry` means.
  expect(briefs[1]).toContain("The last attempt failed");
  expect(briefs[1]).toContain("answer is 42");
  // A branch that was not accepted is not left lying around.
  expect(await repo.git("branch", "--list", "sgx/*")).toBe("");
});

test("a worker that changes nothing is retried, not accepted", async () => {
  const { repo, graph } = await brokenRepo();
  const result = await fix(graph, repo.root, "answer is wrong", {
    target: "src/answer.ts#answer",
    asker: calm,
    memoryJournal: true,
    attempts: 1,
    work: worker(() => {}),
  });
  expect(result.attempts[0]?.changed).toEqual([]);
  expect(result.decision.target).toBe("give-up");
});

test("a worker that needs a person goes to a person, whatever the tests say", async () => {
  const { repo, graph } = await brokenRepo();
  const result = await fix(graph, repo.root, "answer is wrong", {
    target: "src/answer.ts#answer",
    asker: calm,
    memoryJournal: true,
    work: worker(fixAnswer, { status: "needs-input", summary: "should it be 42 or 43?" }),
  });
  expect(result.decision.target).toBe("ask-owner");
  expect(result.branch).toBeNull();
});

test("--dry-run prepares the brief and calls no worker", async () => {
  const { repo, graph } = await brokenRepo();
  let called = false;
  const result = await fix(graph, repo.root, "answer.test.ts fails", {
    target: "src/answer.ts#answer",
    asker: calm,
    memoryJournal: true,
    dryRun: true,
    work: async () => {
      called = true;
      throw new Error("should not run");
    },
  });
  expect(called).toBe(false);
  expect(result.decision.target).toBe("dry-run");
  expect(result.brief).toContain("## Symptom");
  expect(result.brief).toContain("tests/answer.test.ts");
});

test("an unknown target is refused before a worktree is made", async () => {
  const { repo, graph } = await brokenRepo();
  const result = await fix(graph, repo.root, "x", { target: "nothing#here", asker: calm });
  expect(result.decision.reason).toContain("is not a symbol");
  expect((await repo.git("worktree", "list")).trim().split("\n")).toHaveLength(1);
});

test("the same attempt at the same commit never pays a worker twice", async () => {
  const { repo, graph } = await brokenRepo();
  let calls = 0;
  const run = () =>
    fix(graph, repo.root, "answer.test.ts fails: expected 42", {
      target: "src/answer.ts#answer",
      asker: calm,
      attempts: 1,
      // A file journal, so the second run is the same situation as a resumed one.
      work: async (_brief, dir) => {
        calls += 1;
        fixAnswer(dir);
        return { summary: "changed the constant", changed: ["src/answer.ts"], status: "done" as const, provider: "test", model: "test", cost: null, usage: null };
      },
    });
  const first = await run();
  expect(first.decision.target).toBe("accept");
  expect(calls).toBe(1);

  // Same target, same HEAD, same attempt: the claim holds and the worker is not called again.
  const second = await run();
  expect(calls).toBe(1);
  expect(second.attempts[0]?.summary).toBe("changed the constant");
});

test("a provider with no effort levels is not sent one", async () => {
  const { NO_EFFORT, TIER_EFFORT } = await import("./worker.ts");
  // jev's fx adapter refuses an exact effort rather than approximating it, so the tier reaches it
  // as the tier alone. Sending one would fail the run before the worker started.
  expect(NO_EFFORT.has("fx")).toBe(true);
  expect(TIER_EFFORT.deep).toBe("high");
});

test("the brief carries the code, the coverage and the blast radius", () => {
  const brief = briefFor({
    symptom: "it returns 41",
    target: { qualname: "answer", path: "src/answer.ts", line: 1 },
    source: "export function answer() { return 41; }",
    tests: ["tests/answer.test.ts"],
    callers: "2 callers in 1 file",
  });
  expect(brief).toContain("src/answer.ts:1");
  expect(brief).toContain("2 callers in 1 file");
  expect(brief).toContain("- tests/answer.test.ts");
  expect(brief).not.toContain("The last attempt failed");
});

test("a symbol nothing covers is never accepted, because nothing could check it", async () => {
  const { repo, graph } = await brokenRepo();
  await repo.write("src/lonely.ts", "export function lonely(): number {\n  return 1;\n}\n");
  await repo.commit("lonely", "2024-01-02T00:00:00Z");
  await indexRepo(graph);
  const result = await fix(graph, repo.root, "lonely is wrong", {
    target: "src/lonely.ts#lonely",
    asker: calm,
    memoryJournal: true,
    attempts: 1,
    work: worker((dir) => writeFileSync(join(dir, "src/lonely.ts"), "export function lonely(): number {\n  return 2;\n}\n")),
  });
  expect(result.attempts[0]?.passed).toBe(false);
  expect(result.attempts[0]?.detail).toContain("nothing covers this symbol");
  expect(result.decision.target).toBe("give-up");
});

test.each(ROUTE_EXAMPLES.map((e) => [e.name, e] as const))("sgx-route: %s", async (_name, example) => {
  const policy = await routePolicy();
  const built = policy.buildState(example.input as unknown as JSONValue);
  const decision = policy.decide(example.answers, { facts: built.facts, state: built.state });
  expect({ action: decision.action, target: decision.target }).toEqual(example.expect);
});

test.each(FINISH_EXAMPLES.map((e) => [e.name, e] as const))("sgx-finish: %s", async (_name, example) => {
  const policy = await finishPolicy();
  const built = policy.buildState(example.input as unknown as JSONValue);
  const decision = policy.decide(example.answers, { facts: built.facts, state: built.state });
  expect({ action: decision.action, target: decision.target }).toEqual(example.expect);
});

test("sgx-route and sgx-finish keep their numbers out of what is sent", async () => {
  const route = await routePolicy();
  const { state } = route.buildState(ROUTE_EXAMPLES[0]!.input as unknown as JSONValue);
  expect(Object.keys(state as Record<string, unknown>).sort()).toEqual(["brief", "source", "target"]);
  const finish = await finishPolicy();
  const built = finish.buildState(FINISH_EXAMPLES[0]!.input as unknown as JSONValue);
  expect(Object.keys(built.state as Record<string, unknown>).sort()).toEqual(["summary", "task"]);
});
