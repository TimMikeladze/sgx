import { afterEach, expect, test } from "bun:test";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph, SGX_DIR } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { enrich } from "./enrich.ts";
import { acceptProposals, parseProposals, proposalMaterials } from "./proposals.ts";
import { buildVocabulary } from "./taxonomy.ts";

const RECORDED = join(import.meta.dir, "..", "..", "test", "fixtures", "semantic", "mini.json");

const repos: TempRepo[] = [];
afterEach(async () => {
  while (repos.length) await repos.pop()!.cleanup();
});

const SUGGESTED = [
  "- [x] **sessions** — creating, storing and clearing a logged-in user's session · evidence: src/auth/store.ts",
  "- [ ] **naming** — normalising how people's names are displayed · evidence: src/util/format.ts",
  "- [x] **auth** — anything about logging in",
  "- [x] **Two Words** — not a concept name",
].join("\n");

test("the materials carry the vocabulary, the unrouted questions and the answer format", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  copyFileSync(RECORDED, join(repo.root, SGX_DIR, "semantic.json"));
  await enrich(graph, { now: 1_700_000_000_000 });
  graph.db.run("INSERT INTO route_cache (question, vocab, text, concepts, abstain, model, ts) VALUES ('q', 'v', 'what is the weather', '[]', 0.9, 'jev', 1)");

  const text = proposalMaterials(graph, { max: 3 });
  expect(text).toContain("Propose up to 3 new concepts");
  expect(text).toMatch(/- auth\s+\d+\s+authentication/);
  expect(text).toContain('- "what is the weather"');
  expect(text).toContain("- [ ] **name** — criteria");
  expect(text).toContain("src/auth/");
  graph.close();
});

test("only ticked, well-formed proposals are accepted, and they join the vocabulary", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  writeFileSync(join(repo.root, "sgx.json"), JSON.stringify({ exclude: ["vendor/**"] }));
  expect(parseProposals(SUGGESTED).map((p) => [p.name, p.ticked])).toEqual([["sessions", true], ["naming", false], ["auth", true], ["Two Words", true]]);

  const r = acceptProposals(repo.root, SUGGESTED);
  expect(r.accepted).toEqual([{ name: "sessions", detail: "creating, storing and clearing a logged-in user's session" }]);
  expect(r.rejected.map((x) => x.name)).toEqual(["auth", "Two Words"]);
  expect(r.pending).toBe(1);
  const cfg = JSON.parse(readFileSync(join(repo.root, "sgx.json"), "utf8"));
  expect(cfg.exclude).toEqual(["vendor/**"]);
  expect(cfg.concepts).toEqual({ sessions: "creating, storing and clearing a logged-in user's session" });

  const graph = openGraph(repo.root);
  await indexRepo(graph);
  const v = buildVocabulary(graph);
  expect(v.concepts.get("sessions")).toBe("creating, storing and clearing a logged-in user's session");
  expect(v.kinds.get("sessions")).toBe("repo");
  graph.close();

  // Nothing ticked: nothing written.
  const none = acceptProposals(repo.root, SUGGESTED.replaceAll("[x]", "[ ]"));
  expect(none.accepted).toEqual([]);
});
