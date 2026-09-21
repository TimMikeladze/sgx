import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureWithHistory } from "../../test/helpers/repo.ts";
import { appendLive } from "../harness/live.ts";
import { answerInbox, listRunSummaries, liveStream, previewFile, resolvePreview, RunPoller, runDetail } from "./runs.ts";
import { startUiServer } from "./server.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sgx-runs-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** A run as `sgx build` leaves it: one accepted task, one waiting on an open question, one stream. */
function fixtureRun(root: string, runId = "2026-01-01-abcde"): string {
  const dir = join(root, ".sgx/harness", runId);
  mkdirSync(dir, { recursive: true });
  const run = (id: string, status: string) => ({ id, status, attempt: 1, tier: "standard", branch: null, commit: null, reason: null, checks: [], stages: [{ attempt: 1, stage: "work", status: "ok", reason: null, ms: 12 }], question: null, mutated: false });
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      runId, brief: "make it work", branch: `sgx/run-${runId}`, base: "HEAD", created: 1000, updated: 2000,
      tasks: [{ id: "t1", title: "one", kind: "code", brief: "b" }, { id: "t2", title: "two", kind: "code", brief: "b" }],
      runs: { t1: run("t1", "accepted"), t2: run("t2", "waiting") }, commits: ["abc1234"], requests: 0, done: false,
    }),
  );
  writeFileSync(join(dir, "log.jsonl"), `${JSON.stringify({ ts: 1000, event: "plan", tasks: 2 })}\n{"truncated\n${JSON.stringify({ ts: 1500, event: "verify", task: "t1" })}\n`);
  writeFileSync(join(dir, "inbox.jsonl"), `${JSON.stringify({ id: "q1", ts: 1500, task: "t2", question: "metric or imperial?", status: "open", answer: null, reason: null })}\n`);
  appendLive(root, runId, "t1", 1, { kind: "attempt", text: "attempt 1" });
  appendLive(root, runId, "t1", 1, { kind: "result", text: "done", data: { changed: ["a.ts"] } });
  return runId;
}

test("runs are listed with task counts, open questions and streams; a log-only run is still planning", async () => {
  const root = await tempRoot();
  const id = fixtureRun(root);
  mkdirSync(join(root, ".sgx/harness/2026-01-02-plan0"), { recursive: true });
  writeFileSync(join(root, ".sgx/harness/2026-01-02-plan0/log.jsonl"), `${JSON.stringify({ ts: 5, event: "survey" })}\n`);
  // Not a run: no state and no log.
  mkdirSync(join(root, ".sgx/harness/empty"), { recursive: true });

  const runs = listRunSummaries(root);
  expect(runs.map((r) => r.runId).sort()).toEqual([id, "2026-01-02-plan0"]);
  const full = runs.find((r) => r.runId === id)!;
  expect(full.counts).toEqual({ accepted: 1, waiting: 1 });
  expect(full.open).toBe(1);
  expect(full.streams).toBe(1);
  expect(full.commits).toBe(1);
  const planning = runs.find((r) => r.runId === "2026-01-02-plan0")!;
  expect(planning.hasState).toBe(false);
  expect(planning.created).toBe(5);
});

test("a run's detail carries the state, the log tail without its broken line, the inbox and the streams", async () => {
  const root = await tempRoot();
  const id = fixtureRun(root);
  const d = runDetail(root, id, { log: 1 });
  expect(d.state?.tasks).toHaveLength(2);
  expect(d.log.map((l) => l.event)).toEqual(["verify"]);
  expect(d.inbox[0]?.question).toBe("metric or imperial?");
  expect(d.streams.map((s) => [s.task, s.attempt])).toEqual([["t1", 1]]);
  expect(liveStream(root, id, "t1-1").events.map((e) => e.kind)).toEqual(["attempt", "result"]);
});

test("unknown runs are 404s and names that could leave the run directory are 400s", async () => {
  const root = await tempRoot();
  const id = fixtureRun(root);
  expect(() => runDetail(root, "nope")).toThrow(expect.objectContaining({ status: 404 }));
  expect(() => runDetail(root, "..")).toThrow(expect.objectContaining({ status: 400 }));
  expect(() => liveStream(root, id, "../state")).toThrow(expect.objectContaining({ status: 400 }));
  expect(() => liveStream(root, id, "t9-1")).toThrow(expect.objectContaining({ status: 404 }));
});

test("answering a question settles it once; a second answer, an unknown id or an empty answer is refused", async () => {
  const root = await tempRoot();
  const id = fixtureRun(root);
  expect(() => answerInbox(root, id, { id: "q1", answer: "  " })).toThrow(expect.objectContaining({ status: 400 }));
  expect(() => answerInbox(root, id, { id: "q9", answer: "x" })).toThrow(expect.objectContaining({ status: 404 }));
  const entry = answerInbox(root, id, { id: "q1", answer: "metric" });
  expect(entry).toMatchObject({ status: "answered", answer: "metric" });
  expect(runDetail(root, id).inbox[0]).toMatchObject({ status: "answered", answer: "metric" });
  expect(() => answerInbox(root, id, { id: "q1", answer: "imperial" })).toThrow(expect.objectContaining({ status: 409 }));
});

test("the poller is silent on its first scan and then reports which of a run's files changed", async () => {
  const root = await tempRoot();
  const id = fixtureRun(root);
  const poller = new RunPoller(root);
  expect(poller.tick()).toEqual([]);
  expect(poller.tick()).toEqual([]);
  appendLive(root, id, "t2", 1, { kind: "attempt" });
  // A brand-new run appears too: the CLI started it while the UI was open.
  mkdirSync(join(root, ".sgx/harness/fresh"), { recursive: true });
  writeFileSync(join(root, ".sgx/harness/fresh/log.jsonl"), "{}\n");
  const events = poller.tick();
  expect(events).toHaveLength(2);
  expect(events).toEqual(expect.arrayContaining([{ runId: id, what: "live" }, { runId: "fresh", what: "log" }]));
  poller.stop();
});

test("the preview is the configured url, else a static build, else a note; static files stay inside the build", async () => {
  const root = await tempRoot();
  expect(resolvePreview(root, "r").kind).toBe("none");
  mkdirSync(join(root, "dist/assets"), { recursive: true });
  writeFileSync(join(root, "dist/index.html"), "<p>app</p>");
  writeFileSync(join(root, "dist/assets/a.js"), "1");
  expect(resolvePreview(root, "r")).toMatchObject({ kind: "static", url: "/preview/r/" });
  expect(previewFile(root, "/assets/a.js")).toBe(join(root, "dist/assets/a.js"));
  expect(previewFile(root, "/some/route")).toBe(join(root, "dist/index.html"));
  expect(previewFile(root, "/../package.json")).toBeNull();
  expect(previewFile(root, "/missing.png")).toBeNull();
  mkdirSync(join(root, ".sgx"), { recursive: true });
  writeFileSync(join(root, ".sgx/harness.json"), JSON.stringify({ preview: { port: 5173 } }));
  expect(resolvePreview(root, "r")).toMatchObject({ kind: "port", url: "http://127.0.0.1:5173/" });
});

test("the server answers /api/runs, answers a question over POST and serves the static preview", async () => {
  const repo = await fixtureWithHistory();
  cleanups.push(() => repo.cleanup());
  const id = fixtureRun(repo.root);
  mkdirSync(join(repo.root, "dist"), { recursive: true });
  writeFileSync(join(repo.root, "dist/index.html"), "<p>the app</p>");
  const ui = await startUiServer({ root: repo.root, port: 0, watch: false });
  cleanups.push(() => ui.stop());

  const list = (await (await fetch(`${ui.url}/api/runs`)).json()) as { runs: { runId: string }[] };
  expect(list.runs.map((r) => r.runId)).toEqual([id]);
  const detail = (await (await fetch(`${ui.url}/api/runs/${id}`)).json()) as { preview: { kind: string; url: string } };
  expect(detail.preview.kind).toBe("static");
  expect((await fetch(`${ui.url}/api/runs/${id}/live/t1-1`)).status).toBe(200);
  expect((await fetch(`${ui.url}/api/runs/${id}/calls`)).status).toBe(200);
  expect((await fetch(`${ui.url}/api/runs/nope`)).status).toBe(404);

  const post = (body: unknown) => fetch(`${ui.url}/api/runs/${id}/inbox`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect((await post({ id: "q1", answer: "metric" })).status).toBe(201);
  expect((await post({ id: "q1", answer: "again" })).status).toBe(409);

  const page = await fetch(`${ui.url}${detail.preview.url}`);
  expect(await page.text()).toContain("the app");
  expect((await fetch(`${ui.url}/runs/${id}`)).status).toBe(200);
});
