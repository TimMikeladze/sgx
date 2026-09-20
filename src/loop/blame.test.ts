import { afterEach, expect, test } from "bun:test";
import type { JSONValue, QuestionSchema } from "@jev/core";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { makeTempRepo, GIT_ENV, type TempRepo } from "../../test/helpers/repo.ts";
import { blame } from "./blame.ts";
import type { Probe } from "./bisect.ts";
import { commitProbes, commitRange, makeCommitRunner, type CommitCandidate } from "./commits.ts";
import type { ProbeRun } from "./hunt.ts";
import type { Asker } from "./jev.ts";
import { EXAMPLES, blamePolicy, blamePrior } from "./policies/blame.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/**
 * A repository whose history has one commit that breaks a test: `answer()` returns 41 from commit
 * `bad` onwards. Every commit also touches an unrelated file, so the range needs filtering.
 */
async function repoWithRegression(): Promise<{ repo: TempRepo; graph: Graph; base: string; bad: string }> {
  const repo = await makeTempRepo("sgx-blame-");
  cleanups.push(() => repo.cleanup());
  const src = (n: number) => `export function answer(): number {\n  return ${n};\n}\n`;
  await repo.write("src/answer.ts", src(42));
  await repo.write("tests/answer.test.ts", 'import { answer } from "../src/answer.ts";\n\nexport function testAnswer(): void {\n  if (answer() !== 42) throw new Error("answer");\n}\n');
  await repo.commit("first", "2024-01-01T00:00:00Z");
  const base = (await repo.git("rev-parse", "HEAD")).trim();

  for (const i of [1, 2]) {
    await repo.write(`docs/note-${i}.md`, `note ${i}\n`);
    await repo.commit(`docs ${i}`, `2024-01-0${i + 1}T00:00:00Z`);
  }
  await repo.write("src/answer.ts", src(41));
  await repo.commit("make it faster", "2024-01-05T00:00:00Z");
  const bad = (await repo.git("rev-parse", "HEAD")).trim();
  for (const i of [3, 4]) {
    await repo.write(`docs/note-${i}.md`, `note ${i}\n`);
    await repo.commit(`docs ${i}`, `2024-01-0${i + 3}T00:00:00Z`);
  }

  const graph = openGraph(repo.root);
  cleanups.push(() => graph.close());
  await indexRepo(graph);
  return { repo, graph, base, bad };
}

const flat: Asker = {
  kind: "test",
  async ask(_state: JSONValue, questions: Record<string, QuestionSchema>) {
    const answers: Record<string, JSONValue> = {};
    for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: id === "consistent" ? 0.9 : 0.5 };
    return { answers, model: "test-judge", requestId: null, usage: null };
  },
};

test("a probe at a commit covers every commit up to it, which is what makes it a bisect", () => {
  const commits = [
    { sha: "a", short: "a" },
    { sha: "b", short: "b" },
    { sha: "c", short: "c" },
  ] as CommitCandidate[];
  const probes = commitProbes(commits);
  expect(probes.map((p) => p.covers)).toEqual([["a"], ["a", "b"], ["a", "b", "c"]]);
  expect(probes[0]?.kind).toBe("commit");
  expect(probes[1]?.file).toBe("b");
});

test("the range is only the commits that touched a candidate file", async () => {
  const { repo, graph, base } = await repoWithRegression();
  const all = await commitRange(graph, repo.root, base, []);
  const narrowed = await commitRange(graph, repo.root, base, ["src/answer.ts"]);
  expect(all.length).toBe(5);
  expect(narrowed.map((c) => c.subject)).toEqual(["make it faster"]);
  // Oldest first: a bisect over the wrong order finds the wrong commit.
  expect(all.map((c) => c.subject)).toEqual(["docs 1", "docs 2", "make it faster", "docs 3", "docs 4"]);
  expect(narrowed[0]?.files).toEqual(["src/answer.ts"]);
});

test("the bisect names the commit that introduced it, and never touches the working tree", async () => {
  const { repo, graph, base, bad } = await repoWithRegression();
  const before = await repo.git("rev-parse", "HEAD");
  // The truth: the symptom reproduces at `bad` and every commit after it.
  const order = (await commitRange(graph, repo.root, base, [])).map((c) => c.sha);
  const badIndex = order.indexOf(bad);
  const runner = async (probe: Probe): Promise<ProbeRun> => ({
    probe: probe.id,
    kind: probe.kind,
    command: "fake",
    source: "run",
    failed: order.indexOf(probe.file) >= badIndex,
    exitCode: 0,
    ms: 1,
    covers: probe.covers,
    detail: "",
  });

  const result = await blame(graph, repo.root, "answer.test.ts fails: expected 42", {
    since: base,
    asker: flat,
    runner,
    checkouts: 6,
    // Every commit, so the bisect has something to search rather than one candidate.
    workingSet: false,
  });
  expect(result.top[0]?.handle).toBe(bad);
  expect(result.decision.target).toBe("accept");
  // log2(5) probes, not five.
  expect(result.probes.length).toBeLessThanOrEqual(3);
  expect(await repo.git("rev-parse", "HEAD")).toBe(before);
});

test("an empty range says so instead of bisecting nothing", async () => {
  const { repo, graph } = await repoWithRegression();
  const result = await blame(graph, repo.root, "answer.test.ts fails", { since: "HEAD", asker: flat, runner: null });
  expect(result.commits).toHaveLength(0);
  expect(result.decision.target).toBe("widen");
});

test("a test that did not exist at a commit is skipped, not counted as evidence", async () => {
  const { repo, graph, base } = await repoWithRegression();
  const commands = { file: "bun test {file}" };
  const runner = makeCommitRunner(repo.root, commands, { file: "tests/added-later.test.ts" });
  const probes = commitProbes(await commitRange(graph, repo.root, base, []));
  const run = await runner(probes[0]!);
  expect(run.usable).toBe(false);
  expect(run.detail).toContain("does not exist");
  // The worktree it would have used is gone either way.
  expect((await repo.git("worktree", "list")).trim().split("\n")).toHaveLength(1);
});

test("a real checkout runs the test at that commit", async () => {
  const { repo, graph, base, bad } = await repoWithRegression();
  await repo.write(
    "tests/answer.test.ts",
    'import { expect, test } from "bun:test";\nimport { answer } from "../src/answer.ts";\n\ntest("answer is 42", () => {\n  expect(answer()).toBe(42);\n});\n',
  );
  await repo.git("add", "-A");
  await repo.git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "real test");
  const runner = makeCommitRunner(repo.root, { file: "bun test {file}" }, { file: "tests/answer.test.ts", link: [] });
  const commits = await commitRange(graph, repo.root, base, []);
  const probes = commitProbes(commits);
  const at = (sha: string) => probes[commits.findIndex((c) => c.sha === sha)]!;

  // The newest commit is where the regression and the real test meet: it must reproduce.
  const now = await runner(at(commits.at(-1)!.sha));
  expect(now.usable).not.toBe(false);
  expect(now.failed).toBe(true);
  expect(bad).toBeTruthy();
}, 60_000);

test.each(EXAMPLES.map((e) => [e.name, e] as const))("sgx-blame: %s", async (_name, example) => {
  const policy = await blamePolicy();
  const built = policy.buildState(example.input as unknown as JSONValue);
  const decision = policy.decide(example.answers, { facts: built.facts, state: built.state });
  expect({ action: decision.action, target: decision.target }).toEqual(example.expect);
});

test("the prior is read off the family in range order", () => {
  const commits = [{ sha: "a" }, { sha: "b" }] as CommitCandidate[];
  expect(blamePrior(commits, { "introduced--0": { type: "noul", noul: 0.9 } as JSONValue })).toEqual({ a: 0.9, b: 0 });
});

test("GIT_ENV keeps the fixture repositories off this machine's git config", () => {
  expect(GIT_ENV.GIT_CONFIG_GLOBAL).toBe("/dev/null");
});
