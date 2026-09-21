import { afterEach, expect, test } from "bun:test";
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph, SGX_DIR, type Graph } from "../db/graph.ts";
import { packContext } from "../context/pack.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { enrich } from "./enrich.ts";
import { AnthropicNarrator, FixtureNarrator, NARRATOR_MODEL, narratorGate, type Narrator } from "./narrator.ts";
import { freshSummaries, pendingSummaries, summarize, summarySubjects } from "./summaries.ts";

const RECORDED = join(import.meta.dir, "..", "..", "test", "fixtures", "semantic", "mini.json");
const ON = { summaries: "ask", provider: "anthropic" } as const;

const repos: TempRepo[] = [];
afterEach(async () => {
  delete process.env.SGX_OFFLINE;
  delete process.env.ANTHROPIC_API_KEY;
  while (repos.length) await repos.pop()!.cleanup();
});

async function enriched(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  copyFileSync(RECORDED, join(repo.root, SGX_DIR, "semantic.json"));
  await enrich(graph, { now: 1_700_000_000_000 });
  return { repo, graph };
}

/** A recorded narrator answer for every subject the fixture repository has. */
function recordSummaries(repo: TempRepo, graph: Graph): void {
  const texts = Object.fromEntries(summarySubjects(graph).map((s) => [`summary:${s.subject}:${s.hash}`, `Handles ${s.name} for the fixture.`]));
  writeFileSync(join(repo.root, SGX_DIR, "narrator.json"), JSON.stringify({ model: NARRATOR_MODEL, texts }));
}

test("the narrator gate: off by default, blocked offline, fixture first, then a named transport", async () => {
  const { repo, graph } = await enriched();
  expect(narratorGate(repo.root)).toEqual({ run: false, reason: "off" });
  expect(narratorGate(repo.root, { config: ON })).toEqual({ run: false, reason: "no-provider" });
  expect(narratorGate(repo.root, { config: { summaries: "ask", provider: "claude-cli" } })).toMatchObject({ run: true, narrator: { kind: "claude-cli" } });
  process.env.ANTHROPIC_API_KEY = "k";
  expect(narratorGate(repo.root, { config: ON })).toMatchObject({ run: true, narrator: { kind: "anthropic", model: NARRATOR_MODEL } });
  recordSummaries(repo, graph);
  expect(narratorGate(repo.root, { config: ON })).toMatchObject({ run: true, narrator: { kind: "fixture" } });
  process.env.SGX_OFFLINE = "1";
  expect(narratorGate(repo.root, { config: ON })).toEqual({ run: false, reason: "offline" });
  graph.close();
});

test("the Anthropic transport sends the pinned model at temperature 0 and prices its usage", async () => {
  let sent: Record<string, unknown> = {};
  const narrator = new AnthropicNarrator({
    apiKey: "k",
    fetch: (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({ id: "m", type: "message", role: "assistant", model: NARRATOR_MODEL, content: [{ type: "text", text: " Retries calls. " }], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 20 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch,
  });
  const r = await narrator.narrate({ key: "k", system: "s", prompt: "p", maxTokens: 50 });
  expect(sent).toMatchObject({ model: NARRATOR_MODEL, temperature: 0, max_tokens: 50, system: "s" });
  expect(r.text).toBe("Retries calls.");
  expect(r.usd).toBeCloseTo(1000 / 1e6 + (20 * 5) / 1e6);
});

test("summaries are stored as they land, are incremental, and hide when their members change", async () => {
  const { repo, graph } = await enriched();
  recordSummaries(repo, graph);
  const gate = narratorGate(repo.root, { config: ON });
  if (!gate.run) throw new Error("expected the fixture narrator");

  const first = await summarize(graph, gate.narrator, { now: () => Date.UTC(2026, 8, 21) });
  expect(first.written).toBe(first.sent);
  expect(first.written).toBeGreaterThan(0);
  expect(first.failed).toEqual([]);
  expect((await summarize(graph, gate.narrator)).sent).toBe(0);

  const auth = summarySubjects(graph).find((s) => s.subject === "concept:auth")!;
  expect(freshSummaries(graph, [auth.subject])[0]?.text).toBe("Handles auth for the fixture.");

  // A member's body changes: the summary no longer describes its members, so it is not served.
  const member = auth.members[0]!;
  await repo.write(member.path, `${await Bun.file(join(repo.root, member.path)).text()}\n// changed\n`);
  graph.db.run("UPDATE symbols SET body_hash = 'changed' WHERE handle = ?", [member.handle]);
  expect(freshSummaries(graph, [auth.subject])).toEqual([]);
  expect(pendingSummaries(graph).map((s) => s.subject)).toContain(auth.subject);

  // The recording is keyed by member-set hash, so it never replays the old sentence as new:
  // with no live transport the subject fails; with one, the live model writes it.
  const replay = await summarize(graph, gate.narrator);
  expect(replay.written).toBe(0);
  expect(replay.failed[0]?.reason).toContain("not in the recorded narrator texts");
  const live: Narrator = { kind: "anthropic", model: NARRATOR_MODEL, narrate: async () => ({ text: "Rewritten.", model: NARRATOR_MODEL, inputTokens: 1, outputTokens: 1, usd: 0 }) };
  const rewritten = await summarize(graph, new FixtureNarrator(join(repo.root, SGX_DIR, "narrator.json"), live));
  expect(rewritten.written).toBe(replay.failed.length); // the concept and its directory
  expect(freshSummaries(graph, [auth.subject])[0]?.text).toBe("Rewritten.");
  graph.close();
});

test("a failed narration is reported and stores nothing", async () => {
  const { graph } = await enriched();
  const broken: Narrator = { kind: "anthropic", model: NARRATOR_MODEL, narrate: async () => { throw new Error("overloaded"); } };
  const r = await summarize(graph, broken, { limit: 2 });
  expect(r.written).toBe(0);
  expect(r.failed.map((f) => f.reason)).toEqual(["overloaded", "overloaded"]);
  expect(graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM summaries").get()!.n).toBe(0);
  graph.close();
});

test("context packs carry labelled summaries only when asked, inside the same budget", async () => {
  const { repo, graph } = await enriched();
  recordSummaries(repo, graph);
  const gate = narratorGate(repo.root, { config: ON });
  if (!gate.run) throw new Error("expected the fixture narrator");
  await summarize(graph, gate.narrator, { now: () => Date.UTC(2026, 8, 21) });

  const task = "how does login check the password";
  const plain = packContext(graph, task, { budget: 800 });
  expect(plain.text).not.toContain("generated:");
  const withSummaries = packContext(graph, task, { budget: 800, summaries: true });
  expect(withSummaries.text).toMatch(/src\/auth\/: Handles src\/auth for the fixture\. \(generated: claude-haiku-4-5-20251001 2026-09-21\)/);
  expect(withSummaries.tokens).toBeLessThanOrEqual(800);
  graph.close();
});
