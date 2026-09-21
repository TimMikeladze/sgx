import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JSONValue, QuestionSchema } from "jevlang";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import { renderBrief } from "../harness/brief.ts";
import { makeAsk } from "../harness/engine.ts";
import type { TaskFacts } from "../harness/types.ts";
import { fix, seedAgentFiles, suspectsOf } from "./fix.ts";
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

/** Calm, except that it reads every summary as unfinished: checks pass, the judge refuses. */
const doubtful: Asker = {
  kind: "test",
  async ask(_state: JSONValue, questions: Record<string, QuestionSchema>) {
    const answers: Record<string, JSONValue> = {};
    for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: id === "unfinished" ? 0.9 : 0.05 };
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

test("work whose checks pass but is judged unfinished goes to a person on its last attempt, branch kept", async () => {
  const { repo, graph } = await brokenRepo();
  const result = await fix(graph, repo.root, "answer is wrong", {
    target: "src/answer.ts#answer",
    asker: doubtful,
    memoryJournal: true,
    attempts: 2,
    work: worker(fixAnswer, { summary: "fixed it; the docs still say 41" }),
  });
  // Attempt one retries and says why; the last one is not thrown away.
  expect(result.attempts[0]?.finish.target).toBe("retry");
  expect(result.decision.target).toBe("ask-owner");
  expect(result.decision.reason).toContain("fixed it; the docs still say 41");
  expect(result.branch).toMatch(/^sgx\/fix-/);
  expect(await repo.git("show", `${result.branch}:src/answer.ts`)).toContain("42");
});

test("the judge's probabilities come back with the verdict, for the run record", async () => {
  const verdict = await makeAsk(doubtful, { requests: 0 })(await finishPolicy(), {
    task: "t", summary: "s", passed: true, newDrift: 0, changed: 1, attempt: 1, maxAttempts: 3, status: "done",
  });
  expect(verdict.reason).toBe("the checks pass, but the summary reads as part of the task left undone");
  expect(verdict.judged?.unfinished).toBe(0.9);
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
  expect(result.brief).toContain("## What to do");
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

test("the brief carries the packed context, the coverage, and what a retry's hunt found", () => {
  const facts = (over: Partial<TaskFacts> = {}): TaskFacts => ({
    target: { handle: "@a1b2c", qualname: "answer", path: "src/answer.ts", line: 1, id: 1 },
    footprint: ["src/answer.ts"],
    callers: 1,
    callerFiles: 1,
    tests: ["tests/answer.test.ts"],
    drift: 0,
    risk: 0,
    source: "",
    stack: [],
    ...over,
  });
  const task = { id: "t1", title: "it returns 41", kind: "code" as const, brief: "it returns 41" };

  const plain = renderBrief({
    task,
    facts: facts(),
    context: "context · ~40/3,000 tok\n\nsrc/answer.ts\n@a1b2c fn answer(): number",
  });
  expect(plain).toContain("src/answer.ts:1");
  expect(plain).toContain("@a1b2c fn answer(): number");
  expect(plain).toContain("- tests/answer.test.ts");
  expect(plain).not.toContain("The last attempt failed");
  expect(plain).not.toContain("Where the failure points now");

  const retry = renderBrief({
    task,
    facts: facts({ tests: [] }),
    context: "…",
    previous: { summary: "adjusted it", detail: "expected 42, received 40" },
    suspects: [{ handle: "@z9y8x", qualname: "double", path: "src/double.ts", line: 3, p: 0.62 }],
    suspectTests: ["tests/double.test.ts::doubles"],
    answers: ["should it be 42? → yes, 42"],
  });
  expect(retry).toContain("The last attempt failed");
  expect(retry).toContain("62%  double — src/double.ts:3");
  expect(retry).toContain("tests/double.test.ts::doubles");
  // An answer the owner gave earlier in the task is carried into every later attempt.
  expect(retry).toContain("yes, 42");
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
  expect(result.attempts[0]?.detail).toContain("nothing covers this work");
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

test("a worker that failed after it may have edited is never retried, and its work is kept", async () => {
  const { repo, graph } = await brokenRepo();
  let calls = 0;
  const result = await fix(graph, repo.root, "answer.test.ts fails: expected 42, received 41", {
    target: "src/answer.ts#answer",
    asker: calm,
    memoryJournal: true,
    attempts: 3,
    work: async (_brief, dir) => {
      calls += 1;
      // A half-done edit, then the failure jev marks `mutated`: fx does this on every timeout.
      writeFileSync(join(dir, "src/answer.ts"), "export function answer(): number {\n  return 4");
      throw Object.assign(new Error("fx timed out"), { mutated: true, kind: "timeout" });
    },
  });

  // jev's workspace rule: one attempt, and no second provider is handed that directory.
  expect(calls).toBe(1);
  expect(result.mutated).toBe(true);
  expect(result.attempts).toHaveLength(1);
  expect(result.decision.reason).toContain("may already have edited");
  // The partial work is worth looking at, so the branch survives with a `wip:` commit on it.
  expect(result.branch).toMatch(/^sgx\/fix-/);
  expect(await repo.git("show", `${result.branch}:src/answer.ts`)).toContain("return 4");
  expect(await repo.git("log", "-1", "--format=%s", result.branch!)).toStartWith("wip:");
  // The repository itself is untouched, as always.
  expect((await repo.git("status", "--porcelain")).trim()).toBe("");
  await repo.git("branch", "-D", result.branch!);
});

test("the second attempt is not sent a body the first one already holds", async () => {
  const { repo, graph } = await brokenRepo();
  const briefs: string[] = [];
  await fix(graph, repo.root, "answer is wrong", {
    target: "src/answer.ts#answer",
    asker: calm,
    memoryJournal: true,
    attempts: 2,
    work: async (brief, dir) => {
      briefs.push(brief);
      writeFileSync(join(dir, "src/answer.ts"), readFileSync(join(dir, "src/answer.ts"), "utf8").replace(/4[12]/, "40"));
      return { summary: "adjusted it", changed: ["src/answer.ts"], status: "done" as const, provider: "test", model: "test", cost: null, usage: null };
    },
  });
  expect(briefs).toHaveLength(2);
  // Attempt one was given the source; attempt two is reminded that it already has it.
  expect(briefs[0]).toContain("return 41");
  expect(briefs[1]).toContain("unchanged since sent");
});

test("a hunt over the failure becomes the ranked suspects the next brief carries", () => {
  const { suspects, tests } = suspectsOf({
    top: [{ handle: "@aaa", p: 0.62 }, { handle: "@bbb", p: 0.21 }],
    candidates: [
      { handle: "@aaa", qualname: "normalize", path: "src/bisect.ts", line: 71 },
      { handle: "@bbb", qualname: "update", path: "src/bisect.ts", line: 96 },
    ],
    available: [
      { id: "src/bisect.test.ts::normalize sums to 1", covers: ["@aaa"] },
      { id: "src/unrelated.test.ts", covers: ["@zzz"] },
    ],
  } as unknown as Parameters<typeof suspectsOf>[0]);
  expect(suspects.map((s) => s.qualname)).toEqual(["normalize", "update"]);
  expect(suspects[0]?.p).toBe(0.62);
  // Only probes that touch a suspect: a test covering nothing on the list separates nothing.
  expect(tests).toEqual(["src/bisect.test.ts::normalize sums to 1"]);
});

test("a provider failure that cannot have edited gives its claim back, so the attempt can run again", async () => {
  const { repo, graph } = await brokenRepo();
  let calls = 0;
  const run = (fail: boolean) =>
    fix(graph, repo.root, "answer.test.ts fails: expected 42", {
      target: "src/answer.ts#answer",
      asker: calm,
      attempts: 1,
      // A file journal, so the claim outlives the process the way a resumed run's would.
      work: async (_brief, dir) => {
        calls += 1;
        if (fail) throw Object.assign(new Error("codex is not authenticated"), { kind: "auth", mutated: false });
        fixAnswer(dir);
        return { summary: "changed the constant", changed: ["src/answer.ts"], status: "done" as const, provider: "test", model: "test", cost: null, usage: null };
      },
    });

  const failed = await run(true);
  expect(failed.decision.reason).toContain("codex is not authenticated");
  expect(failed.mutated).toBe(false);

  // Same target, same HEAD, same attempt: nothing was paid for, so it is not a duplicate.
  const second = await run(false);
  expect(calls).toBe(2);
  expect(second.decision.target).toBe("accept");
  await repo.git("branch", "-D", second.branch!).catch(() => {});
});

test("the worker's wiring reaches the worktree, and never reaches the commit", async () => {
  const { repo, graph } = await brokenRepo();
  // `sgx init` writes these and repositories commonly gitignore them, so a worktree of HEAD has
  // neither — and a worker without them greps a repository sgx has already indexed.
  await repo.write(".mcp.json", JSON.stringify({ mcpServers: { sgx: { command: "sgx", args: ["mcp"] } } }));
  await repo.write("AGENTS.md", "## sgx\n\nuse the sgx tools.\n");
  await repo.write(".gitignore", ".mcp.json\nAGENTS.md\n");
  await repo.commit("ignore the wiring", "2024-01-03T00:00:00Z");

  let sawWiring = false;
  const result = await fix(graph, repo.root, "answer.test.ts fails: expected 42, received 41", {
    target: "src/answer.ts#answer",
    asker: calm,
    memoryJournal: true,
    attempts: 1,
    work: async (_brief, dir) => {
      sawWiring = existsSync(join(dir, ".mcp.json")) && existsSync(join(dir, "AGENTS.md"));
      fixAnswer(dir);
      return { summary: "changed the constant", changed: ["src/answer.ts"], status: "done" as const, provider: "test", model: "test", cost: null, usage: null };
    },
  });

  expect(sawWiring).toBe(true);
  expect(result.decision.target).toBe("accept");
  // The branch carries the fix and nothing else.
  expect((await repo.git("show", "--name-only", "--format=", result.branch!)).trim()).toBe("src/answer.ts");
  await repo.git("branch", "-D", result.branch!);
});

test("seeding copies only what is there, and never overwrites the worktree's own", async () => {
  const { repo } = await brokenRepo();
  const dir = await repo.git("rev-parse", "--show-toplevel");
  expect(await seedAgentFiles(repo.root, dir.trim())).toEqual([]);
});
