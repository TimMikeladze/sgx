import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONValue, QuestionSchema } from "jevlang";
import { makeTempRepo } from "../../test/helpers/repo.ts";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import type { Asker } from "../loop/jev.ts";
import { resolvePlaywright } from "./capture.ts";
import { runShots } from "./checks.ts";
import { ConfigError, mergeConfig } from "./config.ts";
import { appendLive, listStreams, liveDir, readLive, streamName } from "./live.ts";
import { readState, runBuild } from "./run.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const calm: Asker = {
  kind: "test",
  async ask(_state: JSONValue, questions: Record<string, QuestionSchema>) {
    const answers: Record<string, JSONValue> = {};
    for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: 0.05 };
    return { answers, model: "test-judge", requestId: null, usage: null };
  },
};

test("a stream is appended and read back; a truncated line is skipped and odd task ids stay one path segment", async () => {
  const root = await mkdtemp(join(tmpdir(), "sgx-live-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  expect(streamName("a/b c", 2)).toBe("a_b_c-2");
  appendLive(root, "r1", "t1", 1, { kind: "attempt", text: "attempt 1" });
  appendFileSync(join(liveDir(root, "r1"), "t1-1.jsonl"), '{"t": 1, "kind"');
  appendFileSync(join(liveDir(root, "r1"), "t1-1.jsonl"), "\n");
  appendLive(root, "r1", "t1", 1, { kind: "tool", tool: "edit", args: { path: "a.ts" } });
  expect(readLive(root, "r1", "t1-1")?.map((e) => e.kind)).toEqual(["attempt", "tool"]);
  expect(readLive(root, "r1", "t1-1", 1)?.map((e) => e.kind)).toEqual(["tool"]);
  expect(readLive(root, "r1", "missing-1")).toBeNull();
  expect(readLive(root, "..", "t1-1")).toBeNull();
  expect(listStreams(root, "r1")).toMatchObject([{ name: "t1-1", task: "t1", attempt: 1 }]);
  expect(listStreams(root, "none")).toEqual([]);
});

test("a run writes each attempt's stream: start, stages, the worker's result and edits, checks and the verdict", async () => {
  const repo = await makeTempRepo("sgx-live-run-");
  cleanups.push(() => repo.cleanup());
  await repo.write("package.json", JSON.stringify({ name: "fixture", scripts: { test: "bun test" } }));
  await repo.write("src/answer.ts", "export function answer(): number {\n  return 41;\n}\n");
  await repo.write("tests/answer.test.ts", 'import { expect, test } from "bun:test";\nimport { answer } from "../src/answer.ts";\n\ntest("answer is 42", () => {\n  expect(answer()).toBe(42);\n});\n');
  await repo.commit("first", "2024-01-01T00:00:00Z");
  const graph = openGraph(repo.root);
  cleanups.push(() => graph.close());
  await indexRepo(graph);

  await runBuild(graph, repo.root, "fix it", {
    config: mergeConfig({ attempts: 1 }),
    tasks: [{ id: "t1", title: "answer returns 41", kind: "code", brief: "answer returns 41, it should return 42", target: "src/answer.ts#answer" }],
    asker: calm,
    memoryJournal: true,
    runId: "live-run",
    work: async (_brief, dir) => {
      const path = join(dir, "src/answer.ts");
      writeFileSync(path, readFileSync(path, "utf8").replace("41", "42"));
      return { summary: "changed src/answer.ts", changed: ["src/answer.ts"], status: "done", provider: "test", model: "test", cost: null, usage: null };
    },
  });

  expect(readState(repo.root, "live-run")?.runs.t1?.status).toBe("accepted");
  const events = readLive(repo.root, "live-run", "t1-1") ?? [];
  const kinds = events.map((e) => e.kind);
  expect(kinds[0]).toBe("attempt");
  expect(kinds.at(-1)).toBe("end");
  for (const k of ["stage", "work", "result", "check"] as const) expect(kinds).toContain(k);
  expect(events.find((e) => e.kind === "tool")).toMatchObject({ tool: "edit", args: { path: "src/answer.ts" } });
  expect(events.at(-1)?.text).toBe("accept");
  expect(events.every((e, i) => i === 0 || e.t >= events[i - 1]!.t)).toBe(true);
});

test("the config reads a preview and a shots check, and refuses a shots check without a url", () => {
  const c = mergeConfig({ preview: { url: "http://localhost:3000", port: 3000 }, checks: [{ kind: "shots", url: "http://localhost:3000", optional: true }] });
  expect(c.preview).toEqual({ url: "http://localhost:3000", port: 3000 });
  expect(c.checks[0]).toMatchObject({ kind: "shots", name: "shots", url: "http://localhost:3000", optional: true });
  expect(() => mergeConfig({ checks: [{ kind: "shots" }] })).toThrow(ConfigError);
  expect(() => mergeConfig({ preview: { port: 0 } })).toThrow(ConfigError);
});

test.skipIf(resolvePlaywright([process.cwd(), import.meta.dir]) !== null)("without playwright-core a shots check is skipped with a note, not failed", async () => {
  const r = await runShots("http://127.0.0.1:1/", join(tmpdir(), "sgx-shots-none"), tmpdir());
  expect(r).toMatchObject({ passed: true, skipped: true });
  expect(r.detail).toContain("playwright-core");
});
