import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshSearch } from "../search/index.ts";
import { find } from "./find.ts";
import { indexDir, memoryGraph } from "../db/graph.ts";
import { boosts, feedback, metrics, recordEdit, recordLookup, renderMetrics } from "./feedback.ts";

const roots: string[] = [];
function project() {
  const root = mkdtempSync(join(tmpdir(), "sgx-feedback-"));
  roots.push(root);
  return root;
}
const previous = process.env.SGX_FEEDBACK;
beforeEach(() => { process.env.SGX_FEEDBACK = "1"; });
afterEach(() => {
  process.env.SGX_FEEDBACK = previous;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("each edit target belongs to the latest prompt in that session, once, within 30 minutes", () => {
  const root = project();
  recordLookup(root, "A", "change retry delay", ["lib.ts"], 40, 0);
  recordLookup(root, "A", "change retry delay", ["./lib.ts", "lib.ts", "../escape.ts"], 80, 1);
  recordLookup(root, "B", "change retry delay", [], 10, 2);
  recordEdit(root, "A", [join(root, "lib.ts"), "missing.ts", "../escape.ts"], 101);
  recordEdit(root, "A", ["missing.ts"], 110);
  recordEdit(root, "B", ["missing.ts"], 202);
  recordEdit(root, "B", ["late.ts"], 31 * 60_000);
  recordEdit(root, "", ["unknown.ts"], 203);
  recordLookup(root, "A", "logging", ["other.ts"], 20, 204);
  recordEdit(root, "A", ["other.ts"], 203);
  const m = metrics(root);
  expect(m).toEqual({
    lookups: 4, repeated: 1, empty: 1, tasksWithEdits: 2, tasksWithHits: 1,
    suggestions: 3, edited: 3, hits: 1, misses: 2,
    chars: 150, matchedChars: 80, missedChars: 10, unassessedChars: 60,
    medianFirstEditMs: 150, helpful: 0, irrelevant: 0, mostMissed: [{ path: "missing.ts", count: 2 }],
  });
  expect(renderMetrics(m)).toContain("1 suggested, 2 missed");
  expect(boosts(root, "change retry delay").get("missing.ts")).toBe(0.2);
  expect(boosts(root, "logging").size).toBe(0);
});

test("ratings override edits for this checkout and search, without storing prompt words or session IDs", () => {
  const root = project();
  mkdirSync(join(root, ".git"));
  const query = "where is the confidentialQuokka retry";
  recordLookup(root, "secret-session", query, ["lib.ts"], 100);
  recordEdit(root, "secret-session", ["lib.ts"]);
  feedback(root, query, "lib.ts", false);
  expect(boosts(root, "retry confidential quokka").get("lib.ts")).toBeLessThan(0);
  expect(boosts(root, "retry").size).toBe(0);
  expect(boosts(project(), query).size).toBe(0);
  feedback(root, query, "lib.ts", true);
  expect(boosts(root, query).get("lib.ts")).toBeGreaterThan(0.3);
  expect(metrics(root)).toMatchObject({ helpful: 1, irrelevant: 0 });
  expect(() => feedback(root, query, "../private.ts", true)).toThrow();
  expect(readFileSync(join(root, ".git/sgx/feedback.db"), "utf8")).not.toMatch(/secret-session|quokka|confidential/i);
});

test("the oldest lookups and associated boosts expire at the retention limit", () => {
  const root = project();
  recordLookup(root, "A", "rare query", ["lib.ts"], 100);
  recordEdit(root, "A", ["lib.ts"]);
  for (let i = 0; i < 500; i++) recordLookup(root, "A", "other query", [], 0);
  expect(metrics(root)).toMatchObject({ lookups: 500, chars: 0, repeated: 499 });
  expect(boosts(root, "rare query").size).toBe(0);
});

test("reading a new checkout creates no files and an unavailable store leaves hooks and ranking alone", () => {
  const root = project();
  expect(metrics(root).lookups).toBe(0);
  recordEdit(root, "A", ["lib.ts"]);
  expect(existsSync(indexDir(root))).toBe(false);
  mkdirSync(indexDir(root));
  writeFileSync(join(indexDir(root), "feedback.db"), "broken");
  recordLookup(root, "A", "query", ["lib.ts"], 100);
  recordEdit(root, "A", ["lib.ts"]);
  expect(boosts(root, "query").size).toBe(0);
  expect(() => feedback(root, "query", "lib.ts", true)).toThrow();
});

test("find reranks existing candidates and SGX_FEEDBACK=0 restores the original order", async () => {
  const root = project();
  const graph = memoryGraph(root);
  try {
    for (const path of ["first.ts", "other.ts"]) {
      writeFileSync(join(root, path), "// quarantine\n");
      graph.stmt("INSERT INTO files(path, hash) VALUES (?, '1')").run(path);
    }
    refreshSearch(graph);
    const ranked = async () => (await find(graph, "quarantine")).hits.map((hit) => hit.path);
    const initial = await ranked();
    expect(initial).toHaveLength(2);
    feedback(root, "quarantine", initial[1]!, true);
    expect(await ranked()).toEqual([...initial].reverse());
    process.env.SGX_FEEDBACK = "0";
    expect(await ranked()).toEqual(initial);
  } finally {
    graph.close();
  }
});
