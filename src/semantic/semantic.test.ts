import { afterEach, expect, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph, SGX_DIR, type Graph } from "../db/graph.ts";
import { packContext } from "../context/pack.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { CONFIRMED, edgePrecision, enrichEdges, judgeAmbiguous, unjudgedTestEdges, type EdgeSource } from "./edges.ts";
import { enrich, pendingSubjects, STORE_BATCH } from "./enrich.ts";
import { FixtureJudge, fixtureJudge } from "./fixture.ts";
import { JevJudge, toJudgement, type FetchLike } from "./jev.ts";
import { whereAnswer } from "./answer.ts";
import { DEFAULT_WHERE_LIMIT, matchConcepts, renderWhere, where } from "./query.ts";
import { NO_CONCEPT, routeConcepts, storedVocabulary } from "./route.ts";
import { conceptsOfSymbol, coverage, listConcepts, pruneIneligible, symbolsOfConcept } from "./store.ts";
import { buildVocabulary, repoConcepts } from "./taxonomy.ts";
import type { Judge, Vocabulary } from "./types.ts";

const RECORDED = join(import.meta.dir, "..", "..", "test", "fixtures", "semantic", "mini.json");

const repos: TempRepo[] = [];
afterEach(async () => {
  while (repos.length) await repos.pop()!.cleanup();
});

/** The mini fixture, indexed and enriched from the recorded judgements — never from the network. */
async function enriched(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  copyFileSync(RECORDED, join(repo.root, SGX_DIR, "semantic.json"));
  await enrich(graph, { now: 1_700_000_000_000 });
  return { repo, graph };
}

test("the vocabulary is derived from the repository and excludes docs and hidden trees", async () => {
  const { graph } = await enriched();
  const v = buildVocabulary(graph);
  expect(v.concepts.has("auth")).toBe(true); // a base role
  expect(v.kinds.get("auth")).toBe("role");
  const repo = repoConcepts(graph, 1);
  expect([...repo.keys()]).toContain("auth"); // src/auth, a repository concept
  expect([...repo.keys()].some((c) => c === "docs" || c.startsWith("."))).toBe(false);
  expect(v.concepts.size).toBeLessThanOrEqual(96);
  graph.close();
});

test("enrichment stores concepts, is incremental, and recounts", async () => {
  const { repo, graph } = await enriched();
  const c = coverage(graph);
  expect(c.judged).toBeGreaterThan(20);
  expect(c.stale).toBe(0);
  expect(c.model).toBe("jev-1.13.0");
  expect(listConcepts(graph, { used: true }).length).toBeGreaterThan(2);

  // Nothing changed, so a second pass sends nothing.
  const again = await enrich(graph, { now: 1_700_000_100_000 });
  expect(again.sent).toBe(0);
  expect(again.judged).toBe(0);

  // An edited *body* makes that symbol pending again — a comment above it would not, which is what
  // stable body hashes are for.
  const source = await Bun.file(join(repo.root, "src/auth/login.ts")).text();
  await repo.write("src/auth/login.ts", source.replace('"invalid user"', '"invalid user, again"'));
  await indexRepo(graph);
  const pending = pendingSubjects(graph);
  expect(pending.length).toBeGreaterThan(0);
  expect(pending.every((p) => p.path === "src/auth/login.ts")).toBe(true);
  expect(pending.some((p) => p.qualname === "login")).toBe(true);
  expect(coverage(graph).stale).toBe(pending.length);
  graph.close();
});

test("`where` answers a question through concepts, with the judge's confidence", async () => {
  const { graph } = await enriched();
  const r = where(graph, "where is authentication handled");
  expect(r.unenriched).toBe(false);
  expect(r.concepts[0]?.concept).toBe("auth");
  expect(r.hits.length).toBeGreaterThan(0);
  expect(r.hits.every((h) => h.confidence >= 0.35)).toBe(true);
  expect(r.hits.some((h) => h.path === "src/auth/login.ts")).toBe(true);
  expect(renderWhere(r)).toContain("auth");

  // Words meet after stemming, so "retry" reaches a concept described with "retries".
  expect(matchConcepts(graph, "sessions").map((m) => m.concept)).toContain("auth");
  expect(where(graph, "zzzz nothing").hits).toEqual([]);

  const login = symbolsOfConcept(graph, "auth").find((h) => h.qualname === "login");
  expect(login).toBeDefined();
  expect(conceptsOfSymbol(graph, login!.handle)[0]?.concept).toBe("auth");
  graph.close();
});

test("an unenriched repository says so instead of answering", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  const r = where(graph, "authentication");
  expect(r.unenriched).toBe(true);
  expect(renderWhere(r)).toContain("sgx enrich");
  graph.close();
});

test("concept seeds reach the context packer without changing an unenriched repo", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  const before = packContext(graph, "authentication and sessions", { budget: 1200 });

  copyFileSync(RECORDED, join(repo.root, SGX_DIR, "semantic.json"));
  await enrich(graph, { now: 1_700_000_000_000 });
  const after = packContext(graph, "authentication and sessions", { budget: 1200 });

  // The packer is unchanged until a semantic layer exists, and then it can only see more.
  expect(before.symbols.length).toBeGreaterThan(0);
  expect(after.symbols.some((s) => s.path === "src/auth/login.ts")).toBe(true);
  expect(after.tokens).toBeLessThanOrEqual(1200);
  graph.close();
});

test("recorded judgements are replayed, and unknown concepts are dropped rather than invented", async () => {
  const { repo, graph } = await enriched();
  expect(fixtureJudge(repo.root)).toBeInstanceOf(FixtureJudge);
  const judge = new FixtureJudge(RECORDED);
  const subjects = pendingSubjects(graph, { force: true });
  const narrow: Vocabulary = { concepts: new Map([["auth", "sessions"]]), kinds: new Map([["auth", "role"]]) };
  const r = await judge.judge(subjects, narrow);
  expect(r.judgements.length).toBeGreaterThan(0);
  expect(r.judgements.every((j) => j.concepts.every((c) => c.concept === "auth"))).toBe(true);
  graph.close();
});

test("a System One response maps onto a judgement, and errors do not retry forever", async () => {
  const vocabulary: Vocabulary = { concepts: new Map([["auth", "a"], ["cache", "b"]]), kinds: new Map() };
  const j = toJudgement(
    "@abcde",
    {
      concept: { choice: "auth", confidence: 0.9, probabilities: { auth: 0.9, cache: 0.1, nonsense: 0.4 } },
      api: { noul: 0.82 },
      risk: { score: 1.07, confidence: 0.44 },
    },
    "jev-1.13.0",
    vocabulary,
  );
  // The whole distribution is kept, ordered, and concepts outside the vocabulary are dropped.
  expect(j.concepts).toEqual([{ concept: "auth", confidence: 0.9 }, { concept: "cache", confidence: 0.1 }]);
  expect(j.api).toBe(0.82);
  expect(j.riskConfidence).toBe(0.44);

  let calls = 0;
  const failing: FetchLike = async () => {
    calls++;
    return new Response("{}", { status: 500 });
  };
  const judge = new JevJudge({ apiKey: "k", backoffMs: 0, fetch: failing, concurrency: 1 });
  const result = await judge.judge([{ handle: "@a", qualname: "a", kind: "function", path: "a.ts", signature: "", doc: "", source: "x" }], vocabulary);
  expect(result.judgements).toEqual([]);
  expect(result.failed[0]?.handle).toBe("@a");
  expect(calls).toBe(3); // one attempt plus two retries

  const unauthorized = new JevJudge({ apiKey: "k", backoffMs: 0, fetch: async () => new Response("{}", { status: 401 }), concurrency: 1 });
  await expect(unauthorized.judge([{ handle: "@a", qualname: "a", kind: "function", path: "a.ts", signature: "", doc: "", source: "x" }], vocabulary)).rejects.toThrow(/rejected the API key/);
});

test("a vague question matches no concept lexically, and routing answers it with one model call", async () => {
  const { graph } = await enriched();
  const vague = "where do we prove who the caller is";
  expect(matchConcepts(graph, vague)).toEqual([]);
  expect(renderWhere(where(graph, vague))).toContain("--route");

  // Routing asks the model to choose from the stored vocabulary; here that answer is canned.
  const vocabulary = storedVocabulary(graph);
  expect(vocabulary.concepts.has("auth")).toBe(true);
  let sent = "";
  const routed = await routeConcepts(graph, vague, {
    apiKey: "k",
    fetch: async (_url, init) => {
      sent = String(init.body);
      return new Response(
        JSON.stringify({ model: "jev-1.13.0", answers: { concept: { choice: "auth", confidence: 0.94, probabilities: { auth: 0.94 } }, api: { noul: 0 }, risk: { score: 0 } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  expect(routed.map((c) => c.concept)).toEqual(["auth"]);
  expect(sent).toContain(vague);
  expect(routed[0]!.symbols).toBeGreaterThan(0);

  const answered = where(graph, vague, { concepts: routed });
  expect(answered.hits.some((h) => h.path === "src/auth/login.ts")).toBe(true);
  graph.close();
});

test("one description word inside a longer question is a weak match, and says so", async () => {
  const { graph } = await enriched();

  // "sessions" is the whole question and reaches auth through its description: all of what was
  // asked landed on one concept, so the match stands on its own.
  const whole = matchConcepts(graph, "sessions");
  expect(whole[0]?.concept).toBe("auth");
  expect(whole[0]?.strength).toBe("strong");
  expect(renderWhere(where(graph, "sessions"))).not.toContain("weak match");

  // The same word inside a question about something else scores identically — every unique
  // description word is worth 1.5 — so only coverage separates them. It must not read as a verdict.
  const brush = matchConcepts(graph, "session ledger resending bodies");
  expect(brush[0]?.concept).toBe("auth");
  expect(brush[0]?.score).toBe(whole[0]!.score);
  expect(brush[0]?.strength).toBe("weak");
  expect(brush[0]?.words).toBe(1);
  expect(brush[0]?.of).toBe(4);

  const text = renderWhere(where(graph, "session ledger resending bodies"));
  expect(text).toContain("weak match: 1 of 4 question words");
  expect(text).toContain("--route");
  graph.close();
});

test("routing can abstain: the model preferring none-of-these answers nothing", async () => {
  const { graph } = await enriched();
  let sent = "";
  const answer = (probabilities: Record<string, number>) => async (_url: string, init: RequestInit) => {
    sent = String(init.body);
    const choice = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]![0];
    return new Response(JSON.stringify({ model: "jev-1.13.0", answers: { concept: { choice, confidence: 0.6, probabilities }, api: { noul: 0 }, risk: { score: 0 } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  // The abstention option is offered to the model, or a `choice` question must name something.
  const abstained = await routeConcepts(graph, "what is the weather", { apiKey: "k", fetch: answer({ [NO_CONCEPT]: 0.8, auth: 0.2 }) });
  expect(sent).toContain(NO_CONCEPT);
  expect(abstained).toEqual([]);

  // A real concept beating it is still an answer, and a routed answer is never the weak kind.
  const routed = await routeConcepts(graph, "who is the caller", { apiKey: "k", fetch: answer({ auth: 0.7, [NO_CONCEPT]: 0.3 }) });
  expect(routed.map((c) => c.concept)).toEqual(["auth"]);
  expect(routed[0]?.strength).toBe("strong");
  expect(routed[0]?.via).toBe("model");
  graph.close();
});

test("judgements for symbols that stopped being eligible are pruned", async () => {
  const { repo, graph } = await enriched();
  const before = graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM symbol_concepts").get()!.n;
  expect(before).toBeGreaterThan(0);

  // Making every source file a test file makes every judged symbol ineligible.
  await repo.write("sgx.json", JSON.stringify({ tests: ["**/*"] }));
  await indexRepo(graph);
  const pruned = graph.tx(() => pruneIneligible(graph));
  expect(pruned).toBe(before);
  expect(graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM symbol_concepts").get()!.n).toBe(0);
  expect(graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM enrich_state").get()!.n).toBe(0);
  graph.close();
});

test("the precision pass drops tests edges a judge rejects and re-applies after re-indexing", async () => {
  const { graph } = await enriched();
  const before = graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM edges WHERE kind = 'tests'").get()!.n;
  expect(before).toBeGreaterThan(0);
  expect(unjudgedTestEdges(graph).length).toBeGreaterThan(0);

  const r = await enrichEdges(graph, fixtureJudge(graph.root)! as unknown as EdgeSource, { now: 1_700_000_000_000 });
  expect(r.verdicts).toBeGreaterThan(0);
  expect(r.applied.dropped).toBeGreaterThan(0);
  const after = graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM edges WHERE kind = 'tests'").get()!.n;
  expect(after).toBe(before - r.applied.dropped);

  // Verdicts are keyed by handle, so re-indexing rebuilds the edges and the pass re-applies.
  await indexRepo(graph, { force: true });
  expect(graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM edges WHERE kind = 'tests'").get()!.n).toBe(after);
  expect(edgePrecision(graph).droppable).toBe(r.applied.dropped);
  graph.close();
});

test("an ambiguous call site is resolved to one candidate, and the rest keep a trace", async () => {
  const { graph } = await enriched();
  // The mini fixture has no ambiguity of its own, so the groups are built by hand from real symbols.
  const rows = graph.db
    .query<{ handle: string; qualname: string; path: string; line: number; kind: string }, []>(
      "SELECT s.handle, s.qualname, f.path, s.start_line AS line, s.kind FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.kind != 'module' ORDER BY s.handle LIMIT 3",
    )
    .all();
  const [src, a, b] = rows;
  const group = {
    srcHandle: src!.handle,
    srcQualname: src!.qualname,
    srcPath: src!.path,
    line: 1,
    kind: "calls",
    name: "handle",
    candidates: [a!, b!].map((c) => ({ handle: c.handle, qualname: c.qualname, path: c.path, line: c.line, kind: c.kind })),
  };
  const asker = {
    ask: async () => ({
      answers: { target: { choice: a!.handle, confidence: 0.91, probabilities: { [a!.handle]: 0.91, [b!.handle]: 0.09 } } },
      model: "jev-1.13.0",
    }),
  };
  const verdicts = await judgeAmbiguous(graph, asker, [group]);
  expect(verdicts).toHaveLength(2);
  expect(verdicts.find((v) => v.dstHandle === a!.handle)!.verdict).toBeGreaterThanOrEqual(CONFIRMED);
  // The rejected candidate is lowered, not deleted: sgx never claims a call graph is complete.
  expect(verdicts.find((v) => v.dstHandle === b!.handle)!.verdict).toBeLessThan(CONFIRMED);
  graph.close();
});

test("judgements reach disk in batches, so an interrupted pass keeps what it paid for", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  copyFileSync(RECORDED, join(repo.root, SGX_DIR, "semantic.json"));
  const recorded = fixtureJudge(repo.root)!;
  const vocabulary = buildVocabulary(graph);
  const all = await recorded.judge(pendingSubjects(graph), vocabulary);
  expect(all.judgements.length).toBeGreaterThan(STORE_BATCH);

  // A judge that fails after the first batch: everything already stored must survive the throw.
  const failing: Judge = {
    kind: "fixture",
    model: recorded.model,
    async judge(_subjects, _vocabulary, opts) {
      for (const j of all.judgements.slice(0, STORE_BATCH)) opts?.onJudgement?.(j);
      throw new Error("connection reset");
    },
  };
  await expect(enrich(graph, { judge: failing, now: 1_700_000_000_000 })).rejects.toThrow("connection reset");
  expect(coverage(graph).judged).toBe(STORE_BATCH);

  // And the next pass only has to send what was never judged.
  const rest = await enrich(graph, { now: 1_700_000_100_000 });
  expect(rest.sent).toBe(all.judgements.length - STORE_BATCH + rest.failed.length);
  expect(coverage(graph).judged).toBe(all.judgements.length);
  graph.close();
});

test("`where` returns ten hits by default and drops the concept column when there is one concept", async () => {
  const { graph } = await enriched();
  expect(where(graph, "where is authentication handled").hits.length).toBeLessThanOrEqual(DEFAULT_WHERE_LIMIT);
  const r = where(graph, "where is authentication handled");
  const rows = renderWhere(r).split("\n").slice(1);
  // One concept: its name is in the header, so repeating it on every row is paid-for noise.
  expect(new Set(r.hits.map((h) => h.concept)).size).toBe(1);
  expect(rows.every((line) => !line.includes(" auth "))).toBe(true);
  expect(rows[0]).toMatch(/^@\w+ +\d+% \w/);
  graph.close();
});

test("where falls back to the question's own identifiers when the whole phrase names nothing", async () => {
  const { graph } = await enriched();
  // "callers of login" is no symbol's name, but `login` is, and the question words are not searched.
  const a = whereAnswer(graph, "callers of login");
  expect(a.empty).toBe(false);
  expect(a.fallback.some((s) => s.name === "login")).toBe(true);
  expect(whereAnswer(graph, "callers of zzzNoSuchThing").empty).toBe(true);
  graph.close();
});
