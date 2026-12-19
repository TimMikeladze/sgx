import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeTempRepo } from "../../test/helpers/repo.ts";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { across } from "./across.ts";
import { ask, sessionMatches } from "./ask.ts";
import { buildAtlas } from "./areas.ts";
import { renderBrief, briefPaths } from "./brief.ts";
import { promptContext } from "./context.ts";
import { find, renderFind } from "./find.ts";
import { feedback, metrics } from "./feedback.ts";
import { handleHook } from "./hook.ts";
import { readNotes, writeNote } from "./notes.ts";
import { readClaude } from "./sessions.ts";
import { words } from "./text.ts";
import { runV2 } from "./cli.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function fixture() {
  const repo = await makeTempRepo();
  cleanup.push(repo.cleanup);
  await repo.write("worker.ts", `// A dead worker leaves a job locked until the queue reclaims it.
const EXPIRY_SECONDS = 300;
export function unlockJob(age: number) { return age > EXPIRY_SECONDS; }`);
  await repo.write("docs/setup.md", "# Installation\n\n## Ports\n\nPostgres uses 5544 because port 5432 is usually taken.");
  await repo.write("docs/worker.md", "---\ntitle: Job recovery\ndescription: A worker recovers abandoned jobs.\ncovers:\n  - worker.ts\n---\n# Job recovery");
  const root = realpathSync(repo.root);
  const graph = openGraph(root);
  cleanup.push(() => graph.close());
  await indexRepo(graph);
  return { repo, graph, root };
}

test("a Markdown passage is indexed without front matter and stays current in the same process", async () => {
  const { graph, repo } = await fixture();
  const question = "Why does Postgres use port 5544?";
  const first = await find(graph, question);
  const reply = await ask(graph, buildAtlas(graph, [], []), [], [], question);
  expect(reply.symbols.map(s => s.path).slice(0, 5)).toEqual(first.hits.map(h => h.path));
  expect(renderFind(first)).toContain("5432 is usually taken");
  expect((await promptContext(graph, question)).text).toContain("5432 is usually taken");
  await repo.write("docs/setup.md", "# Ports\nPostgres uses port 5544 because of a service conflict.");
  await indexRepo(graph);
  expect(renderFind(await find(graph, question))).toContain("service conflict");
  expect((await find(graph, "unlockJob")).hits[0]?.qualname).toBe("unlockJob");
});

test("covered documents keep their real path in the brief, search and one-time hook", async () => {
  const { root, graph } = await fixture();
  const notes = readNotes(root, graph);
  const brief = renderBrief(briefPaths(graph, notes, [], ["worker.ts"]));
  const hits = renderFind(await find(graph, "unlockJob", { notes }));
  const open = () => handleHook(graph, { session_id: "a", hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "worker.ts" } });
  for (const text of [brief, hits, (await open())?.hookSpecificOutput.additionalContext]) {
    expect(text).toContain("[docs/worker.md]");
  }
  expect((await open())?.hookSpecificOutput.additionalContext).not.toContain("[docs/worker.md]");
  expect(await open()).toBeNull();
});

test("shared notes still reach the hook when the local drafts directory is a symlink", async () => {
  const { graph, root } = await fixture();
  mkdirSync(join(root, ".sgx/v2"), { recursive: true });
  symlinkSync(join(root, "docs"), join(root, ".sgx/v2/learn"), "dir");
  const reply = await handleHook(graph, {
    session_id: "unavailable-drafts", hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "worker.ts" },
  });
  expect(reply?.hookSpecificOutput.additionalContext).toContain("[docs/worker.md]");
});

test("later messages match a new topic while commands and secret lines stay out", () => {
  const transcript = ["start", "We chose the fossil adapter because the previous decoder was lossy.", "fossil adapter password=example"].map((text, i) =>
    JSON.stringify({ sessionId: "s", cwd: "/tmp", type: i ? "assistant" : "user", timestamp: new Date(i * 1000).toISOString(), message: { content: i ? [{ type: "text", text }] : text } })).join("\n");
  const s = { ...readClaude(transcript, "session.jsonl", "/tmp")!, state: "ended" as const };
  const hits = sessionMatches([s], words("fossil adapter"));
  expect(hits[0]?.excerpt).toContain("lossy");
  expect(JSON.stringify(hits)).not.toContain("password");
  expect(sessionMatches([s], words("fossil adapter"), s.id)).toEqual([]);
});

test("search only named checkout roots, deduplicate them and show matching current rules", async () => {
  const a = await fixture();
  const b = await fixture();
  for (const { root, graph } of [a, b]) writeNote(root, graph, { kind: "rule", title: "Recover abandoned jobs", status: "accepted", anchors: ["worker.ts"] });
  const question = "recover abandoned jobs";
  const rows = await across(a.root, question, [".", b.root, a.root, "docs"], false);
  expect(rows.projects.map(p => p.root)).toEqual([a.root, b.root]);
  expect(rows.conventions[0]?.sources).toHaveLength(2);
  expect(rows.projects.every(p => !p.answer.sessions.length)).toBe(true);
  expect(rows.skipped).toHaveLength(1);
  expect(existsSync(join(a.root, "docs/.sgx"))).toBe(false);
  await expect(across(a.root, question, [], false)).rejects.toThrow("either");
  const before = process.env.SGX_CONFIG_DIR;
  try {
    process.env.SGX_CONFIG_DIR = a.root;
    await a.repo.write("config.json", JSON.stringify({ enabled: [b.root] }));
    expect((await across(a.root, question, [], true)).projects.map(p => p.root)).toEqual([b.root]);
  } finally {
    process.env.SGX_CONFIG_DIR = before;
  }
});

test("the CLI enforces the prompt budget and hooks record the actual edit target", async () => {
  const { root, graph } = await fixture();
  const result: string[] = [];
  expect(await runV2(root, ["context", "Who calls unlockJob?", "--budget", "128", "--json"], s => result.push(s))).toBe(0);
  expect(JSON.parse(result[0]!).text.length).toBeLessThanOrEqual(128);
  await handleHook(graph, { session_id: "tools", hook_event_name: "UserPromptSubmit", prompt: "Who calls unlockJob?" }, { home: root });
  await handleHook(graph, { session_id: "tools", hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { input: "*** Update File: worker.ts\n" } });
  expect(metrics(root)).toMatchObject({ hits: 1, tasksWithEdits: 1 });
});

test("a helpful file can enter prompt context even when it was absent from the candidate list", async () => {
  const { graph, root } = await fixture();
  const prompt = "Where do we purge orphaned tasks?";
  feedback(root, prompt, "worker.ts", true);
  expect((await promptContext(graph, prompt)).paths).toContain("worker.ts");
});
