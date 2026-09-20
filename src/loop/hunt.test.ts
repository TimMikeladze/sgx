import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { JSONValue, QuestionSchema } from "@jev/core";
import { main } from "../cli.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import type { Probe } from "./bisect.ts";
import { gatherFacts, namedFiles, resolveNamed, sliceSource, stackFrames, subjectsOfTests } from "./facts.ts";
import { hunt, transcriptOf, type ProbeRun } from "./hunt.ts";
import { loadJevSession, type Asker } from "./jev.ts";
import { commandFor, detectProbeCommand } from "./runner.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** The fixture, committed, then edited so the working tree has one changed symbol. */
async function repoWithEdit(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await fixtureWithHistory();
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await indexRepo(graph);
  const file = join(repo.root, "src/auth/login.ts");
  const text = await Bun.file(file).text();
  await Bun.write(file, text.replace('opts.remember ? "long" : "short"', 'opts.remember ? "long" : "SHORT"'));
  await indexRepo(graph);
  return { repo, graph };
}

/**
 * A judge that answers from the question text, so the test does not depend on candidate order:
 * anything whose candidate names `login` is the suspect.
 */
function namingAsker(name: string, opts: { consistent?: number; understood?: number } = {}): Asker {
  return {
    kind: "test",
    async ask(_state: JSONValue, questions: Record<string, QuestionSchema>) {
      const answers: Record<string, JSONValue> = {};
      for (const [id, q] of Object.entries(questions)) {
        if (id.startsWith("suspect--")) {
          const candidate = (q.instructions as { candidate?: { name?: string } } | undefined)?.candidate;
          answers[id] = { type: "noul", noul: candidate?.name === name ? 0.95 : 0.05 };
        } else if (id === "understood") answers[id] = { type: "noul", noul: opts.understood ?? 0.95 };
        else if (id === "consistent") answers[id] = { type: "noul", noul: opts.consistent ?? 0.9 };
      }
      return { answers, model: "test-judge", requestId: null, usage: null };
    },
  };
}

/** A probe runner that reproduces the symptom for the named probes and passes for the rest. */
const runnerFailing = (failing: string[], seen: ProbeRun[] = []) => async (probe: Probe): Promise<ProbeRun> => {
  const run: ProbeRun = {
    probe: probe.id,
    kind: probe.kind,
    command: `fake ${probe.id}`,
    source: "run",
    failed: failing.includes(probe.id),
    exitCode: 0,
    ms: 5,
    covers: probe.covers,
    detail: "",
  };
  seen.push(run);
  return run;
};

test("a stack frame names the file and line, in either common shape", () => {
  expect(stackFrames("at login (src/auth/login.ts:18:9)")).toEqual([{ path: "src/auth/login.ts", line: 18 }]);
  expect(stackFrames('File "app/main.py", line 42')).toEqual([{ path: "app/main.py", line: 42 }]);
  expect(stackFrames("nothing to see here")).toEqual([]);
});

test("a candidate's source is its own lines, clipped", () => {
  expect(sliceSource("a\nb\nc\nd", 2, 3)).toBe("b\nc");
  expect(sliceSource(undefined, 1, 2)).toBe("");
  expect(sliceSource(`${"x".repeat(700)}`, 1, 1)).toContain("more characters");
});

test("a symptom that names a failing test points at the code under it, not the test", async () => {
  const { repo, graph } = await repoWithEdit();
  expect(namedFiles("tests/login.ts fails: expected 'ada-short'")).toEqual(["tests/login.ts"]);
  // A bare basename is how people actually name a failing test.
  expect(resolveNamed(graph, ["login.ts"])).toContain("tests/login.ts");
  const subjects = subjectsOfTests(graph, ["tests/login.ts"]).map((s) => s.qualname);
  expect(subjects).toContain("login");
  expect(subjects).toContain("validate");
  expect(subjects).not.toContain("testLogin");

  const facts = await gatherFacts(graph, repo.root, "tests/login.ts fails: the token is upper case", { workingSet: false, dependencies: false });
  expect(facts.candidates.map((c) => c.qualname)).toContain("login");
  expect(facts.candidates.every((c) => c.origins[0] === "tested")).toBe(true);
});

test("a dirty working tree never pushes aside what the symptom named", async () => {
  const { repo, graph } = await repoWithEdit();
  const facts = await gatherFacts(graph, repo.root, "tests/login.ts fails: the token is upper case");
  // `tested` outranks `changed`, whatever drift or churn the changed files carry.
  expect(facts.candidates[0]?.origins[0]).toBe("tested");
});

test("the facts carry the changed symbol, its coverage and its drift — with no model asked", async () => {
  const { repo, graph } = await repoWithEdit();
  const facts = await gatherFacts(graph, repo.root, "the token is upper case now (src/auth/login.ts:18)");
  const login = facts.candidates.find((c) => c.qualname === "login");
  expect(login).toBeDefined();
  expect(login!.origins).toContain("changed");
  expect(facts.candidates.map((c) => c.qualname)).toContain("validate");
  expect(facts.probes.map((p) => p.id)).toContain("tests/login.ts");
  expect(login!.source).toContain("function login");
  expect(facts.changedFiles).toContain("src/auth/login.ts");
});

test("a judged hunt names the culprit", async () => {
  const { repo, graph } = await repoWithEdit();
  const result = await hunt(graph, repo.root, "login returns the wrong token (src/auth/login.ts:18)", {
    asker: namingAsker("login"),
    runner: runnerFailing(["tests/login.ts"]),
    rounds: 3,
    memoryJournal: true,
  });
  expect(result.judged).toBe(true);
  expect(result.model).toBe("test-judge");
  expect(result.top[0]?.handle).toBe(result.candidates.find((c) => c.qualname === "login")!.handle);
  expect(result.decision.target).toBe("accept");
  // One request for the prior, then one per verdict.
  expect(result.requests).toBeGreaterThanOrEqual(2);
});

test("two probes that split the candidates: the failing one moves the belief, and it decides", async () => {
  const { repo, graph } = await repoWithEdit();
  await repo.write("tests/store.ts", 'import { store } from "../src/auth/store.ts";\n\nexport function testStore(): void {\n  store.clear();\n}\n');
  await indexRepo(graph);
  const ran: ProbeRun[] = [];
  // An uninformative prior on purpose: the probes, not the judge, have to do the work.
  const flat: Asker = {
    kind: "test",
    async ask(_state, questions) {
      const answers: Record<string, JSONValue> = {};
      for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: id === "consistent" ? 0.9 : id === "understood" ? 0.95 : 0.5 };
      return { answers, model: "test-judge", requestId: null, usage: null };
    },
  };
  const result = await hunt(graph, repo.root, "the session is empty after logout", {
    asker: flat,
    runner: runnerFailing(["tests/store.ts"], ran),
    rounds: 4,
    memoryJournal: true,
  });
  expect(result.available.map((p) => p.id).sort()).toEqual(["tests/login.ts", "tests/store.ts"]);
  expect(ran.length).toBeGreaterThan(0);
  const failing = ran.find((r) => r.failed);
  expect(failing).toBeDefined();
  // Whatever the failing probe covers now leads; the prior gave nothing away.
  expect(failing!.covers).toContain(result.top[0]!.handle);
  expect(result.margin).toBeGreaterThan(0);
});

test("a hunt with no judge ranks on the graph alone and refuses to name anything", async () => {
  const { repo, graph } = await repoWithEdit();
  const result = await hunt(graph, repo.root, "login returns the wrong token", { asker: null, runner: null, rounds: 2 });
  expect(result.judged).toBe(false);
  expect(result.requests).toBe(0);
  expect(result.top.length).toBeGreaterThan(0);
  expect(result.decision.target).toBe("review");
  expect(result.decision.reason).toContain("no judge");
});

test("a symptom the judge cannot use asks a question instead of dead-ending", async () => {
  const { repo, graph } = await repoWithEdit();
  const ran: ProbeRun[] = [];
  const result = await hunt(graph, repo.root, "it feels slow", {
    asker: namingAsker("login", { understood: 0.05 }),
    runner: runnerFailing([], ran),
    memoryJournal: true,
  });
  expect(result.locate.action).toBe("clarify");
  expect(result.decision.question).toContain("What actually went wrong");
  expect(ran).toHaveLength(0);
  // One request: the prior. No probe, no verdict — there is nothing to be sure about yet.
  expect(result.requests).toBe(1);
});

test("the answer to that question comes back as one symptom, in jev's own merge shape", async () => {
  const { repo, graph } = await repoWithEdit();
  const { defaultMerge } = await loadJevSession();
  const merged = String(defaultMerge("it feels slow", "What actually went wrong?", "tests/login.ts fails on the token"));
  expect(merged).toContain("it feels slow");
  expect(merged).toContain("tests/login.ts fails on the token");
  const result = await hunt(graph, repo.root, merged, { asker: namingAsker("login"), runner: null });
  expect(result.locate.action).not.toBe("clarify");
  expect(result.candidates.map((c) => c.qualname)).toContain("login");
});

test("nothing that matches means widen, not a guess", async () => {
  const { repo, graph } = await repoWithEdit();
  const result = await hunt(graph, repo.root, "a symptom in no file at all", {
    asker: namingAsker("nothing-matches"),
    runner: null,
    workingSet: false,
    dependencies: false,
  });
  expect(result.candidates).toHaveLength(0);
  expect(result.decision.target).toBe("widen");
  expect(result.requests).toBe(0);
});

test("--dry-run plans the probes and runs none", async () => {
  const { repo, graph } = await repoWithEdit();
  const ran: ProbeRun[] = [];
  const result = await hunt(graph, repo.root, "login returns the wrong token (src/auth/login.ts:18)", {
    asker: namingAsker("login"),
    runner: runnerFailing([], ran),
    dryRun: true,
    memoryJournal: true,
  });
  expect(ran).toHaveLength(0);
  expect(result.available.length).toBeGreaterThan(0);
  expect(result.probes).toHaveLength(0);
});

test("the transcript says what ran, what it showed and what it covered", () => {
  const runs: ProbeRun[] = [{ probe: "tests/login.ts", kind: "test", command: "bun test", source: "run", failed: true, exitCode: 1, ms: 12, covers: ["@a"], detail: "" }];
  const text = transcriptOf(runs, new Map([["@a", { qualname: "login" } as never]]));
  expect(text).toContain("tests/login.ts");
  expect(text).toContain("reproduced the symptom");
  expect(text).toContain("login");
  expect(transcriptOf([], new Map())).toBe("no probe has run yet");
});

test("the probe command comes from the repository, with a template for one case", async () => {
  const { repo } = await repoWithEdit();
  expect(detectProbeCommand(repo.root)).toEqual({ file: "npm test -- {file}", case: "npm test -- {file} -t {test}" });
  expect(commandFor("bun test {file}", "tests/login.ts")).toEqual(["bun", "test", "tests/login.ts"]);
  expect(commandFor("bun test {file} -t {test}", "tests/login.ts", "logs in")).toEqual(["bun", "test", "tests/login.ts", "-t", "logs in"]);
  // A template that names a case, run without one, drops the empty filter rather than passing "".
  expect(commandFor("bun test {file} -t {test}", "tests/login.ts")).toEqual(["bun", "test", "tests/login.ts", "-t"]);
  expect(commandFor("pytest", "tests/test_x.py")).toEqual(["pytest", "tests/test_x.py"]);
});

test("sgx hunt runs from the CLI and reports without editing anything", async () => {
  const { repo } = await repoWithEdit();
  const lines: string[] = [];
  const code = await main(["hunt", "--root", repo.root, "--dry-run", "--no-judge", "login returns the wrong token"], (t) => lines.push(t));
  const text = lines.join("\n");
  expect(code).toBe(1);
  expect(text).toContain("hunt");
  expect(text).toContain("facts only");
});

test("sgx hunt with no symptom prints its usage", async () => {
  const lines: string[] = [];
  expect(await main(["hunt"], (t) => lines.push(t))).toBe(2);
  expect(lines.join("\n")).toContain("usage: sgx hunt");
});
