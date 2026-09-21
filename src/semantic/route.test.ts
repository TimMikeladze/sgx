import { afterEach, expect, test } from "bun:test";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph, SGX_DIR, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { answerWhere, whereAnswer } from "./answer.ts";
import { enrich } from "./enrich.ts";
import { renderWhere } from "./query.ts";
import { NO_CONCEPT, vocabularyEpoch } from "./route.ts";

const RECORDED = join(import.meta.dir, "..", "..", "test", "fixtures", "semantic", "mini.json");

const repos: TempRepo[] = [];
afterEach(async () => {
  delete process.env.SGX_OFFLINE;
  while (repos.length) await repos.pop()!.cleanup();
});

async function indexed(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  return { repo, graph };
}

async function enriched(): Promise<{ repo: TempRepo; graph: Graph }> {
  const { repo, graph } = await indexed();
  copyFileSync(RECORDED, join(repo.root, SGX_DIR, "semantic.json"));
  await enrich(graph, { now: 1_700_000_000_000 });
  return { repo, graph };
}

/** A canned jev transport that counts its calls. */
function jev(probabilities: Record<string, number>) {
  const t = {
    calls: 0,
    opts: {
      apiKey: "k",
      fetch: async () => {
        t.calls++;
        const choice = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]![0];
        return new Response(JSON.stringify({ model: "jev-1.13.0", answers: { concept: { choice, confidence: 0.6, probabilities }, api: { noul: 0 }, risk: { score: 0 } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  };
  return t;
}

test("a weak match is routed through the model and labelled; a strong match is not", async () => {
  const { graph } = await enriched();
  const t = jev({ auth: 0.8, [NO_CONCEPT]: 0.2 });

  const weak = await answerWhere(graph, "session ledger resending bodies", { jev: t.opts });
  expect(t.calls).toBe(1);
  expect(weak.decision.route).toBe(true);
  expect(weak.result.routed?.model).toBe("jev-1.13.0");
  expect(weak.result.concepts[0]?.via).toBe("model");
  expect(weak.text).toContain("chosen by the model (jev-1.13.0)");

  const strong = await answerWhere(graph, "sessions", { jev: t.opts });
  expect(strong.decision).toEqual({ route: false, reason: "strong-match" });
  expect(strong.result.routed).toBeUndefined();
  expect(t.calls).toBe(1);

  // `--route` forces the call even on a strong match.
  await answerWhere(graph, "sessions", { route: true, jev: t.opts });
  expect(t.calls).toBe(2);
  graph.close();
});

test("a cached route makes no call, and a vocabulary change invalidates it", async () => {
  const { graph } = await enriched();
  const t = jev({ auth: 0.9, [NO_CONCEPT]: 0.1 });
  const q = "where do we prove who the caller is";

  await answerWhere(graph, q, { jev: t.opts });
  const again = await answerWhere(graph, `  Where do we PROVE who the caller is `, { jev: t.opts });
  expect(t.calls).toBe(1);
  expect(again.result.routed?.cached).toBe(true);
  expect(again.text).toContain("jev-1.13.0, cached");

  // Rewording a concept is a new vocabulary epoch: the old route no longer answers.
  const before = vocabularyEpoch(graph);
  graph.db.run("UPDATE concepts SET detail = detail || ' and tokens' WHERE name = 'auth'");
  expect(vocabularyEpoch(graph)).not.toBe(before);
  const fresh = await answerWhere(graph, q, { jev: t.opts });
  expect(t.calls).toBe(2);
  expect(fresh.result.routed?.cached).toBe(false);
  graph.close();
});

test("offline, unenriched, config off and a failed call all leave the lexical answer unchanged", async () => {
  const { repo, graph } = await enriched();
  const t = jev({ auth: 0.9 });
  const q = "session ledger resending bodies";
  const lexical = renderWhere(whereAnswer(graph, q).result);

  process.env.SGX_OFFLINE = "1";
  const offline = await answerWhere(graph, q, { jev: t.opts });
  expect(offline.decision).toEqual({ route: false, reason: "offline" });
  expect(renderWhere(offline.result)).toBe(lexical);
  delete process.env.SGX_OFFLINE;

  writeFileSync(join(repo.root, "sgx.json"), JSON.stringify({ route: "off" }));
  expect((await answerWhere(graph, q, { jev: t.opts })).decision).toEqual({ route: false, reason: "config-off" });
  writeFileSync(join(repo.root, "sgx.json"), "{}");

  let failed = "";
  const broken = await answerWhere(graph, q, {
    jev: { apiKey: "k", backoffMs: 0, fetch: async () => new Response("{}", { status: 500 }) },
    onRouteError: (err) => (failed = String(err)),
  });
  expect(failed).toContain("500");
  expect(broken.result.routed).toBeUndefined();
  expect(renderWhere(broken.result)).toBe(lexical);
  expect(t.calls).toBe(0);
  graph.close();

  const plain = await indexed();
  const none = await answerWhere(plain.graph, q, { jev: t.opts });
  expect(none.decision).toEqual({ route: false, reason: "unenriched" });
  expect(t.calls).toBe(0);
  plain.graph.close();
});

test("the model choosing none of these replaces a weak guess with no concept", async () => {
  const { graph } = await enriched();
  const t = jev({ [NO_CONCEPT]: 0.7, auth: 0.3 });
  const a = await answerWhere(graph, "session ledger resending bodies", { jev: t.opts });
  expect(a.result.concepts).toEqual([]);
  expect(a.result.hits).toEqual([]);
  expect(a.result.routed?.abstain).toBeCloseTo(0.7);
  expect(renderWhere(a.result)).toContain("no concept covers");
  graph.close();
});

test("recorded routes in .sgx/semantic.json replay without a transport", async () => {
  const { repo, graph } = await enriched();
  const file = join(repo.root, SGX_DIR, "semantic.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.routes = [{ question: "who is the caller", concepts: [{ concept: "auth", confidence: 0.85 }, { concept: NO_CONCEPT, confidence: 0.15 }] }];
  writeFileSync(file, JSON.stringify(raw));
  const a = await answerWhere(graph, "who is the caller");
  expect(a.result.concepts.map((c) => c.concept)).toEqual(["auth"]);
  expect(a.result.hits.some((h) => h.path === "src/auth/login.ts")).toBe(true);

  // A question the recording lacks, with no key, is a failed route: the lexical answer stands.
  let failed = "";
  const unrecorded = await answerWhere(graph, "session ledger resending bodies", { onRouteError: (e) => (failed = String(e)) });
  expect(failed).toContain("no TypeSafe API key");
  expect(unrecorded.result.routed).toBeUndefined();
  graph.close();
});
