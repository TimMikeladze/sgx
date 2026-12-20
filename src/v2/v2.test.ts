import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyFixture, fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { areaOf } from "./area-key.ts";
import { buildAtlas, headerSummary } from "./areas.ts";
import { ask, explain } from "./ask.ts";
import { commandArgs, parseArgs, runV2 } from "./cli.ts";
import { handleHook, shellPaths, shellWords, touchedPaths } from "./hook.ts";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CATCHING_UP, createV2Server, MCP_TOOLS, offeredTools } from "./mcp.ts";
import { isInstalled } from "./self.ts";
import { COMMAND_MARK, ejectGlobal, ejectV2, initGlobal, initV2, mergeAgentsMd, mergeClaudeSettings, mergeCodexToml, mergeOpencodeJson } from "./init.ts";
import { distill, parseDrafts, type Completer } from "./distill.ts";
import { importV1 } from "./migrate.ts";
import { buildDigest, buildHandoff, knowledgeGaps, renderDigest, renderHandoff } from "./handoff.ts";
import { renderMermaid } from "./graph.ts";
import { supersedeNote } from "./notes.ts";
import { columnsOfRanks, columnsFor, layered, transitiveReduction } from "./layout.ts";
import { anchorStates, freshness, parseAnchor, formatAnchor, parseNote, readNotes, reanchorNotes, serializeNote, slugify, updateNote, writeNote } from "./notes.ts";
import { buildReview } from "./review.ts";
import { coAuthors, GraphView } from "./graph.ts";
import { readReviews, saveReview } from "./reviews.ts";
import { classify, codexCwd, readSessions, testOutcome, testSummary, promptText, readClaude, readCodex, testScope, type SessionView } from "./sessions.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function indexed(repo: TempRepo): Promise<Graph> {
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  cleanups.push(async () => graph.close());
  return graph;
}

async function emptyHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "sgx-v2-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  return home;
}

describe("note files", () => {
  test("anchors and front matter survive a write and a read", () => {
    expect(parseAnchor("src/a.ts#Store.get@3f9a1c2b")).toEqual({ path: "src/a.ts", qualname: "Store.get", hash: "3f9a1c2b" });
    expect(parseAnchor("src/lookup/")).toEqual({ path: "src/lookup/" });
    expect(formatAnchor({ path: "src/a.ts", qualname: "login" })).toBe("src/a.ts#login");
    const text = serializeNote({ kind: "rule", title: 'Retries: never "auto"', status: "accepted", anchors: [{ path: "src/a.ts", qualname: "login", hash: "abcd1234" }, { path: "src/" }], by: "tim 2026-10-18", created: "2026-10-18", body: "Body with `code`." });
    const n = parseNote(text, ".sgx/notes/x.md")!;
    expect(n).toMatchObject({ slug: "x", kind: "rule", title: 'Retries: never "auto"', status: "accepted", by: "tim 2026-10-18", body: "Body with `code`." });
    expect(n.anchors).toEqual([{ path: "src/a.ts", qualname: "login", hash: "abcd1234" }, { path: "src/" }]);
  });

  test("an unknown kind is not a note, and slugs end on a word", () => {
    expect(parseNote("---\nkind: memo\ntitle: x\n---\n", "x.md")).toBeNull();
    const slug = slugify("verify-edit reports success when tests and the type-check were skipped entirely");
    expect(slug.length).toBeLessThanOrEqual(64);
    expect(slug.endsWith("-")).toBe(false);
    expect(slug.split("-").at(-1)).toMatch(/^(were|skipped|entirely|check|type|the)$/);
  });
});

describe("freshness", () => {
  test("a symbol anchor goes changed when its body changes and current again when accepted", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const { note, unknown } = writeNote(repo.root, graph, { kind: "rule", title: "login rejects invalid users", anchors: ["src/auth/login.ts#login", "src/auth/"] });
    expect(unknown).toEqual([]);
    expect(note.anchors[0]!.hash).toMatch(/^[0-9a-z]{8}$/);
    expect(freshness(anchorStates(graph, note))).toBe("current");
    expect(readFileSync(join(repo.root, ".sgx/.gitignore"), "utf8")).toContain("!notes/**");

    await repo.write("src/auth/login.ts", readFileSync(join(repo.root, "src/auth/login.ts"), "utf8").replace('throw new Error("invalid user");', 'throw new Error("no such user");'));
    await indexRepo(graph);
    const read = readNotes(repo.root).find((n) => n.slug === note.slug)!;
    expect(freshness(anchorStates(graph, read))).toBe("changed");

    const accepted = updateNote(repo.root, graph, note.slug, { status: "accepted" });
    expect(freshness(anchorStates(graph, accepted))).toBe("current");

    await repo.write("src/auth/login.ts", "export const nothing = 1;\n");
    await indexRepo(graph);
    expect(freshness(anchorStates(graph, readNotes(repo.root)[0]!))).toBe("missing");
  });

  test("a note follows its symbol to a new file or a new name, and an ambiguous match is left alone", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    writeNote(repo.root, graph, { kind: "rule", title: "validate rejects nameless users", anchors: ["src/auth/login.ts#validate"] });
    const src = readFileSync(join(repo.root, "src/auth/login.ts"), "utf8");
    const fn = src.slice(src.indexOf("/** Reject users"), src.indexOf("/**\n * Log a user in"));
    await repo.write("src/auth/login.ts", `import { validate } from "./validate.ts";\n${src.replace(fn, "")}`);
    await repo.write("src/auth/validate.ts", `import type { User } from "./types.ts";\n\n${fn}`);
    await indexRepo(graph);
    expect(freshness(anchorStates(graph, readNotes(repo.root)[0]!))).toBe("missing");
    const r = reanchorNotes(repo.root, graph);
    expect(r.moved).toEqual([expect.objectContaining({ from: expect.stringContaining("src/auth/login.ts#validate"), to: expect.stringContaining("src/auth/validate.ts#validate"), how: "same body" })]);
    expect(freshness(anchorStates(graph, readNotes(repo.root)[0]!))).toBe("current");
    expect(reanchorNotes(repo.root, graph).moved).toEqual([]);
  });

  test("an anchor the index doesn't know is kept unpinned and reported", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const { note, unknown } = writeNote(repo.root, graph, { kind: "gotcha", title: "x", anchors: ["src/auth/login.ts#nope"] });
    expect(unknown).toEqual(["src/auth/login.ts#nope"]);
    expect(note.anchors[0]!.hash).toBeUndefined();
  });
});

describe("hooks", () => {
  test("a note reaches a session once, before it opens the file, and nothing is added elsewhere", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const home = await emptyHome();
    const start = await handleHook(graph, { hook_event_name: "SessionStart", session_id: "s1" }, { home });
    expect(start?.hookSpecificOutput.additionalContext).toContain("sgx explore");
    writeNote(repo.root, graph, { kind: "gotcha", title: "Session tokens are not unique", body: "Two logins in one millisecond share a token.", anchors: ["src/auth/login.ts#login"] });
    const read = { hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Read", tool_input: { file_path: join(repo.root, "src/auth/login.ts") } };
    const first = await handleHook(graph, read, { home });
    expect(first?.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(first?.hookSpecificOutput.additionalContext).toContain("Session tokens are not unique");
    expect(first?.hookSpecificOutput.additionalContext).toContain("Two logins in one millisecond");
    const repeat = await handleHook(graph, read, { home });
    expect(repeat?.hookSpecificOutput.additionalContext).toContain("sgx read");
    expect(repeat?.hookSpecificOutput.additionalContext).not.toContain("Session tokens");
    expect(await handleHook(graph, read, { home })).toBeNull();
    expect(await handleHook(graph, { ...read, session_id: "s2" }, { home })).not.toBeNull();
    expect(await handleHook(graph, { ...read, tool_input: { file_path: join(repo.root, "src/util/format.ts") } }, { home })).toBeNull();
    expect(await handleHook(graph, { ...read, tool_name: "Bash" }, { home })).toBeNull();
  });

  test("a shell command that reads a noted file brings the note; one naming no file brings nothing", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const home = await emptyHome();
    writeNote(repo.root, graph, { kind: "gotcha", title: "Session tokens are not unique", anchors: ["src/auth/login.ts#login"] });
    const bash = (command: string, session: string, cwd = repo.root) => handleHook(graph, { hook_event_name: "PreToolUse", session_id: session, cwd, tool_name: "Bash", tool_input: { command } }, { home });
    expect((await bash("sed -n '1,40p' src/auth/login.ts | head", "b1"))?.hookSpecificOutput.additionalContext).toContain("Session tokens are not unique");
    expect((await bash("rg -n token login.ts:12", "b2", join(repo.root, "src/auth")))?.hookSpecificOutput.additionalContext).toContain("Session tokens are not unique");
    expect(await bash("ls src/auth && git status", "b3")).toBeNull();
    expect(await bash("cat src/auth/*.ts", "b4")).toBeNull();
    expect(shellPaths(`cat "${join(repo.root, "src/auth/login.ts")}" /etc/hosts missing.ts`, repo.root, repo.root)).toEqual(["src/auth/login.ts"]);
    expect(shellWords("cat 'a b.ts' \"c\\\"d\" e\\ f;g|h $(i)")).toEqual(["cat", "a b.ts", 'c"d', "e f", "g", "h", "i"]);
  });

  test("a prompt about a noted problem brings the note; an unrelated prompt brings nothing", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const home = await emptyHome();
    writeNote(repo.root, graph, { kind: "gotcha", title: "Session tokens collide within one millisecond", anchors: ["src/auth/login.ts#login"] });
    const hit = await handleHook(graph, { hook_event_name: "UserPromptSubmit", session_id: "p", prompt: "why do session tokens collide sometimes?" }, { home });
    expect(hit?.hookSpecificOutput.additionalContext).toContain("Session tokens collide");
    expect(await handleHook(graph, { hook_event_name: "UserPromptSubmit", session_id: "p2", prompt: "add a dark mode toggle to the button" }, { home })).toBeNull();
  });
});

describe("sessions from transcripts", () => {
  const root = "/repo";
  const line = (o: unknown) => JSON.stringify(o);

  test("a Claude Code transcript gives intent, edits, test results and the last message", () => {
    const text = [
      line({ type: "user", sessionId: "c1", cwd: root, gitBranch: "fix-login", timestamp: "2026-10-18T10:00:00Z", message: { role: "user", content: "<system-reminder>noise</system-reminder>fix the login retry" } }),
      line({ type: "assistant", timestamp: "2026-10-18T10:01:00Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/src/auth/login.ts" } }] } }),
      line({ type: "assistant", timestamp: "2026-10-18T10:02:00Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "bun test src/auth" } }] } }),
      line({ type: "user", timestamp: "2026-10-18T10:02:30Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "Exit code 1\n1 fail", is_error: true }] } }),
      line({ type: "user", timestamp: "2026-10-18T10:02:40Z", message: { role: "user", content: "[SYSTEM NOTIFICATION - NOT USER INPUT] background task done" } }),
      line({ type: "assistant", timestamp: "2026-10-18T10:03:00Z", message: { role: "assistant", content: [{ type: "text", text: "Fixed the retry; one test still fails." }] } }),
      line({ type: "assistant", isSidechain: true, timestamp: "2026-10-18T10:04:00Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t3", name: "Edit", input: { file_path: "/repo/other.ts" } }] } }),
    ].join("\n");
    const s = readClaude(text, "/t/c1.jsonl", root)!;
    expect(s).toMatchObject({ id: "c1", agent: "claude", branch: "fix-login", intent: "fix the login retry", prompts: 1, outcome: "Fixed the retry; one test still fails." });
    expect(s.edited.map((e) => e.path)).toEqual(["src/auth/login.ts"]);
    expect(s.commands).toHaveLength(1);
    expect(s.commands[0]).toMatchObject({ kind: "test", ok: false, scope: ["src/auth"] });
  });

  test("a Codex rollout gives the goal as intent and the files its patches touched", () => {
    const patch = 'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: /repo/src/a.ts\\n@@\\n*** End Patch"))';
    const text = [
      line({ timestamp: "2026-10-18T10:00:00Z", type: "session_meta", payload: { id: "x1", cwd: root } }),
      line({ timestamp: "2026-10-18T10:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "start it" }] } }),
      line({ timestamp: "2026-10-18T10:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: '<codex_internal_context source="user_goal"> User set the goal: "redesign the review screen" User set goal status: "active". </codex_internal_context>' }] } }),
      line({ timestamp: "2026-10-18T10:00:03Z", type: "response_item", payload: { type: "custom_tool_call", call_id: "k1", name: "exec", input: patch } }),
    ].join("\n");
    const s = readCodex(text, "/t/x1.jsonl", root)!;
    expect(s.intent).toBe("/goal redesign the review screen");
    expect(s.edited.map((e) => e.path)).toEqual(["src/a.ts"]);
    expect(readCodex(text.replaceAll('"cwd":"/repo"', '"cwd":"/elsewhere"'), "/t/x1.jsonl", root)).toBeNull();
    // A sub-agent's rollout carries its parent's session_meta too; its id stays its own.
    const sub = [
      line({ timestamp: "2026-10-18T10:01:00Z", type: "session_meta", payload: { id: "sub1", cwd: root } }),
      line({ timestamp: "2026-10-18T10:01:00Z", type: "session_meta", payload: { id: "x1", cwd: root } }),
      line({ timestamp: "2026-10-18T10:01:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "research agent standards" }] } }),
    ].join("\n");
    expect(readCodex(sub, "/t/sub1.jsonl", root)?.id).toBe("sub1");
  });

  test("only Codex rollouts whose first cwd is this repository are read", async () => {
    const home = await emptyHome();
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const dir = join(home, ".codex", "sessions", "2026", "11", "01");
    await mkdir(dir, { recursive: true });
    const rollout = (id: string, cwd: string, rest: string) =>
      [line({ timestamp: "2026-11-01T10:00:00Z", type: "session_meta", payload: { id, cwd } }), line({ timestamp: "2026-11-01T10:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: rest }] } })].join("\n");
    await Bun.write(join(dir, "ours.jsonl"), rollout("ours", join(repo.root, "src"), "fix the store"));
    // Another repository's rollout that later quotes this one's path is still not this repository's.
    await Bun.write(join(dir, "theirs.jsonl"), rollout("theirs", "/elsewhere", `look at "cwd":"${repo.root}"`));
    expect(codexCwd(join(dir, "theirs.jsonl"))).toBe("/elsewhere");
    expect(readSessions(repo.root, { home }).map((x) => x.id)).toEqual(["ours"]);
  });

  test("a test run keeps the counts its runner printed, and zero tests is not a pass", () => {
    expect(testSummary(" 198 pass\n 1 fail\n 1740 expect() calls\nRan 199 tests across 13 files. [13.30s]")).toEqual({ ok: false, passed: 198, failed: 1, total: 199 });
    expect(testSummary("Tests:       1 failed, 2 skipped, 5 passed, 8 total")).toEqual({ ok: false, passed: 5, failed: 1, total: 8 });
    expect(testSummary("      Tests  6 passed (6)")).toEqual({ ok: true, passed: 6, failed: 0, total: 6 });
    expect(testSummary("test result: ok. 3 passed; 0 failed; 0 ignored\ntest result: ok. 2 passed; 0 failed; 1 ignored")).toEqual({ ok: true, passed: 5, failed: 0, total: 5 });
    expect(testSummary("============ 1 failed, 4 passed in 0.31s ============")).toEqual({ ok: false, passed: 4, failed: 1, total: 5 });
    // bun exits 0 for a file with no tests in it.
    expect(testSummary("\n 0 pass\n 0 fail\nRan 0 tests across 1 file. [5.00ms]")).toEqual({ ok: false, passed: 0, failed: 0, total: 0 });
    expect(testSummary("============ no tests ran in 0.01s ============")).toMatchObject({ ok: false, total: 0 });
    const line = (o: object) => JSON.stringify({ sessionId: "s1", cwd: "/repo", timestamp: "2026-11-01T10:00:00Z", ...o });
    const s = readClaude(
      [
        line({ type: "user", message: { content: "run the tests" } }),
        line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } }] } }),
        line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: " 12 pass\n 0 fail\nRan 12 tests across 3 files." }] } }),
      ].join("\n"),
      "f.jsonl",
      "/repo",
    )!;
    expect(s.commands[0]).toMatchObject({ kind: "test", ok: true, passed: 12, failed: 0, total: 12 });
  });

  test("commands are classified by what they run, not what a heredoc says", () => {
    expect(classify("cd x && bun test src/v2")).toBe("test");
    expect(classify("python3 - <<'EOF'\n# bun test inside a script\nEOF")).toBe("other");
    expect(classify("bun run typecheck")).toBe("check");
    expect(classify("cat /tmp/sgx-typecheck.log")).toBe("other");
    expect(classify("python3 - <<'EOF'\nprint(1)\nEOF\nbun test src/v2 2>&1 | tail -3")).toBe("test");
    // A run piped into grep exits 0 when grep matches; its own summary says whether it passed.
    expect(testOutcome(" 31 pass\n 1 fail\nRan 32 tests")).toBe(false);
    expect(testOutcome(" 33 pass\n 0 fail")).toBe(true);
    expect(testOutcome("Tests:       2 failed, 10 passed, 12 total")).toBe(false);
    expect(testOutcome("no summary here")).toBeNull();
    expect(classify("sed -i '' 's|bun test a|bun test b|' scripts/x.ts")).toBe("other");
    expect(classify('cd ~/repo && bun test "src/v2"')).toBe("test");
    expect(classify('sgx note gotcha "x"')).toBe("note");
    expect(testScope("bun test src/v2 --timeout 5")).toEqual(["src/v2"]);
    expect(promptText("<command-name>/goal</command-name><command-args>ship it</command-args>")).toBe("/goal ship it");
  });
});

describe("review", () => {
  test("a changed symbol lists its callers, the note it breaks and the test that was not run, then passed", async () => {
    const repo = await fixtureWithHistory();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    writeNote(repo.root, graph, { kind: "rule", title: "login must validate first", anchors: ["src/auth/login.ts#login"], status: "accepted" });
    await repo.write("src/auth/login.ts", readFileSync(join(repo.root, "src/auth/login.ts"), "utf8").replace('"invalid user"', '"rejected user"'));
    const r = await buildReview(graph, readNotes(repo.root, graph), []);
    expect(r.base.label).toBe("HEAD");
    const login = r.symbols.find((s) => s.qualname === "login")!;
    expect(login.callers).toBeGreaterThan(0);
    expect(login.callerAreas).toContain("src");
    expect(r.reach).toContainEqual(expect.objectContaining({ from: "src", to: "src/auth" }));
    expect(r.governing[0]).toMatchObject({ title: "login must validate first", freshness: "changed", status: "accepted" });
    expect(r.tests).toContainEqual({ file: "tests/login.ts", status: "not run" });
    expect(r.missing.join("\n")).toContain("not run after the last edit");
    expect(r.proposed.map((p) => p.title)).toEqual(["login must validate first"]);

    const ran: SessionView = { id: "s", agent: "claude", file: "", cwd: repo.root, worktree: "", branch: "", started: 0, ended: Date.now() + 1000, intent: "", prompts: 1, edited: [], reads: 0, read: [], commands: [{ ts: Date.now() + 1000, cmd: "bun test tests/login.ts", ok: true, kind: "test", scope: ["tests/login.ts"] }], outcome: "", subagents: 0, events: [], state: "ended" };
    const after = await buildReview(graph, readNotes(repo.root, graph), [ran]);
    expect(after.tests).toContainEqual(expect.objectContaining({ file: "tests/login.ts", status: "passed" }));
  });

  test("on a feature branch the change is taken from the merge-base, so committed work still shows", async () => {
    const repo = await fixtureWithHistory();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    await repo.git("checkout", "-q", "-b", "feature");
    await repo.write("src/util/format.ts", `${readFileSync(join(repo.root, "src/util/format.ts"), "utf8")}\nexport const shout = (s: string): string => s.toUpperCase();\n`);
    await repo.commit("add shout", "2026-01-07T10:00:00Z");
    const r = await buildReview(graph, [], []);
    expect(r.base.label).toContain("merge-base");
    expect(r.files.map((f) => f.path)).toContain("src/util/format.ts");
    expect(r.symbols.map((s) => s.qualname)).toContain("shout");
  });
});

describe("atlas and ask", () => {
  test("areas, purposes from header comments, and a layout that fits the box", async () => {
    expect(areaOf("src/index/indexer.ts")).toBe("src/index");
    expect(areaOf("mod/src/lib/x.ts")).toBe("mod");
    expect(areaOf("README.md")).toBe("(root)");
    expect(headerSummary("/**\n * Index the repository. Then more.\n */\nexport {}")).toBe("Index the repository.");
    expect(headerSummary("// eslint-disable\nx")).toBe("");
    expect(headerSummary("// https://docs.expo.dev/guides/using-eslint/\nx")).toBe("");

    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    writeFileSync(join(repo.root, "src/util/index.ts"), "/** Small string helpers shared by the CLI and auth. */\nexport * from \"./format.ts\";\n");
    writeFileSync(join(repo.root, "build.ts"), "export const target = \"bun\";\n");
    const graph = await indexed(repo);
    const atlas = buildAtlas(graph, [], []);
    // src/auth has no entry file: its files' comments describe those files, not the area.
    const auth = atlas.areas.find((a) => a.key === "src/auth")!;
    expect(auth).toMatchObject({ purpose: "", purposeFrom: "none" });
    expect(auth.tour.length).toBeGreaterThan(0);
    expect(atlas.areas.find((a) => a.key === "src/util")).toMatchObject({ purpose: "Small string helpers shared by the CLI and auth.", purposeFrom: "header" });
    expect(atlas.edges).toContainEqual(expect.objectContaining({ from: "src", to: "src/auth" }));
    // tests/login.ts imports src/auth, but a test's imports aren't how the code is built.
    expect(atlas.edges.some((e) => e.from === "tests")).toBe(false);
    // A top-level area takes a concept note anchored to one of its files, since a directory anchor
    // on `src` would cover everything under it.
    writeNote(repo.root, graph, { kind: "concept", title: "What src is for", body: "The entry point.", anchors: ["src/cli.ts"] });
    expect(buildAtlas(graph, readNotes(repo.root), []).areas.find((a) => a.key === "src")).toMatchObject({ purpose: "The entry point.", purposeFrom: "note" });
    // A directory anchor without a slash names that area, not a file in its parent.
    writeNote(repo.root, graph, { kind: "concept", title: "What tests is", body: "Integration tests.", anchors: ["tests"] });
    writeNote(repo.root, graph, { kind: "rule", title: "Keep logins pure", body: "No I/O.", anchors: ["tests"] });
    const after = buildAtlas(graph, readNotes(repo.root), []).areas;
    expect(after.find((a) => a.key === "tests")).toMatchObject({ purpose: "Integration tests.", notes: { concept: 1, rule: 1 } });
    const top = after.find((a) => a.key === "(root)")!;
    expect(top.purpose).not.toBe("Integration tests.");
    expect(top.notes.rule ?? 0).toBe(0);

    const keys = atlas.areas.map((a) => a.key);
    const wide = layered(keys, atlas.edges, columnsFor(keys.length, 1400, 500));
    const tall = layered(keys, atlas.edges, columnsFor(keys.length, 400, 1200));
    expect(wide.nodes.map((n) => n.key).sort()).toEqual([...keys].sort());
    expect(new Set(tall.nodes.map((n) => n.rank)).size).toBeLessThanOrEqual(new Set(wide.nodes.map((n) => n.rank)).size);
    // Three imports between ranks 0 and 1 and one between 1 and 2: the cut goes where the three are,
    // though an even split by area count would put ranks 0 and 1 together.
    expect(columnsOfRanks(3, 2, [0, 1, 2], [[0, 1], [0, 1], [0, 1], [1, 2]])).toEqual([0, 1, 1]);
    // At rest the atlas draws a→b→c, not the a→c that chain already implies.
    const e = (from: string, to: string) => ({ from, to });
    expect(transitiveReduction([e("a", "b"), e("b", "c"), e("a", "c")])).toEqual([e("a", "b"), e("b", "c")]);
    // Inside a cycle every edge is implied by the others; the cycle's edges stay, and an edge into it isn't lost.
    expect(transitiveReduction([e("w", "i"), e("i", "x"), e("x", "r"), e("r", "i"), e("w", "x")])).toEqual([e("w", "i"), e("i", "x"), e("x", "r"), e("r", "i")]);
    const cli = wide.nodes.find((n) => n.key === "src")!;
    const authNode = wide.nodes.find((n) => n.key === "src/auth")!;
    expect(cli.rank).toBeLessThanOrEqual(authNode.rank);

    writeNote(repo.root, graph, { kind: "concept", title: "How login sessions work", body: "A session is a token plus the user, kept in the store.", anchors: ["src/auth/"] });
    const answer = await ask(graph, buildAtlas(graph, readNotes(repo.root), []), readNotes(repo.root), [], "how do login sessions work?");
    expect(answer.notes[0]?.title).toBe("How login sessions work");
    expect(answer.symbols.map((s) => s.qualname)).toContain("login");
  });

  test("the CLI refuses an unknown flag instead of ignoring it", () => {
    expect(() => parseArgs(["notes", "--kindd", "rule"])).toThrow("unknown flag --kindd");
    expect(parseArgs(["note", "rule", "t", "--on", "a", "--on", "b"]).flags.get("on")).toEqual(["a", "b"]);
  });

  test("symbols lists a file's symbols with the full body hash a note pins, and follows an edit", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const { note } = writeNote(repo.root, graph, { kind: "rule", title: "x", anchors: ["src/auth/login.ts#login"] });
    const run = async (...args: string[]) => {
      const said: string[] = [];
      expect(await runV2(repo.root, ["symbols", ...args, "--json"], (s) => void said.push(s))).toBe(0);
      return JSON.parse(said.join("")) as { path: string; qualname: string; kind: string; line: number; end: number; hash: string; exported: boolean }[];
    };
    const rows = await run(join(repo.root, "src/auth/login.ts"));
    const login = rows.find((r) => r.qualname === "login")!;
    expect(login).toMatchObject({ path: "src/auth/login.ts", kind: "function", exported: true });
    expect(login.end).toBeGreaterThan(login.line);
    expect(login.hash.startsWith(note.anchors[0]!.hash!)).toBe(true);
    expect((await run("src/auth")).some((r) => r.path === "src/auth/store.ts")).toBe(true);

    await repo.write("src/auth/login.ts", readFileSync(join(repo.root, "src/auth/login.ts"), "utf8").replace('"invalid user"', '"no such user"'));
    const after = (await run("src/auth/login.ts")).find((r) => r.qualname === "login")!;
    expect(after.hash.startsWith(note.anchors[0]!.hash!)).toBe(false);
    expect(await run("src/nope.ts")).toEqual([]);
  });

  test("path arguments outside the repository are refused; brief on missing paths keeps the paths shape", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const err = console.error;
    const errors: string[] = [];
    console.error = (m: string) => void errors.push(m);
    try {
      for (const args of [["symbols", "../outside.ts"], ["symbols", "/etc/hosts"], ["brief", "src/../../x.ts"], ["graph", "/etc/passwd"], ["graph", "../x"]]) {
        expect(await runV2(repo.root, [...args, "--json"], () => {})).toBe(2);
        expect(errors.pop()).toContain("is outside the repository");
      }
    } finally {
      console.error = err;
    }
    const said: string[] = [];
    expect(await runV2(repo.root, ["brief", "src/nope.ts", "lib/gone.ts", "--json"], (s) => void said.push(s))).toBe(0);
    const briefs = JSON.parse(said.join(""));
    expect(briefs.map((b: { path: string }) => b.path)).toEqual(["src/nope.ts", "lib/gone.ts"]);
    expect(briefs[0]).toMatchObject({ notes: [], owners: [], tests: [], sessions: [], callers: { count: 0 } });
  });

  test("a flag another command takes is refused, before anything is written", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const err = console.error;
    const said: string[] = [];
    console.error = (m: string) => void said.push(m);
    try {
      expect(await runV2(repo.root, ["note", "gotcha", "x", "--dry-run"], () => {})).toBe(2);
    } finally {
      console.error = err;
    }
    expect(said[0]).toContain("note doesn't take --dry-run");
    // A hook wired by v1 passes a subcommand and flags; they are ignored rather than refused.
    expect(commandArgs(["hook", "session-start", "--transparent"])).toEqual({ pos: ["hook"], flags: new Map() });
    expect(existsSync(join(repo.root, ".sgx/notes"))).toBe(false);
  });
});

describe("knowledge graph", () => {
  async function history(): Promise<{ repo: TempRepo; graph: Graph; sha: string }> {
    const repo = await fixtureWithHistory();
    cleanups.push(repo.cleanup);
    await repo.write("src/auth/login.ts", readFileSync(join(repo.root, "src/auth/login.ts"), "utf8").replace('"invalid user"', '"rejected user"'));
    await repo.commit("fix(auth): say rejected instead of invalid\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>", "2026-01-07T10:00:00Z");
    const graph = await indexed(repo);
    const sha = (await repo.git("rev-parse", "HEAD")).trim();
    return { repo, graph, sha };
  }
  const view = (graph: Graph, root: string, sessions: SessionView[] = []) => {
    const notes = readNotes(root, graph);
    return new GraphView({ graph, notes, reviews: readReviews(root), sessions, atlas: buildAtlas(graph, notes, sessions) });
  };
  const session = (root: string, over: Partial<SessionView>): SessionView => ({ id: "s1", agent: "claude", file: "", cwd: root, worktree: "", branch: "main", started: 0, ended: 0, intent: "fix the login message", prompts: 1, edited: [], reads: 0, read: [], commands: [], outcome: "", subagents: 0, events: [], state: "ended", ...over });

  test("a Co-Authored-By trailer makes the agent a person", () => {
    expect(coAuthors("x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nCo-authored-by: Ada <ada@example.com>")).toEqual([
      { id: "person:agent:claude", name: "Claude (agent)", agent: true },
      { id: "person:ada@example.com", name: "Ada", agent: false },
    ]);
  });

  test("a file's neighbourhood joins its commits, the people and agents who wrote them, and its notes", async () => {
    const { repo, graph, sha } = await history();
    writeNote(repo.root, graph, { kind: "gotcha", title: "login error text is matched by the CLI", anchors: ["src/auth/login.ts#login"] });
    const v = view(graph, repo.root);
    const hood = v.neighbourhood("file:src/auth/login.ts")!;
    const group = (key: string) => hood.groups.find((g) => g.key === key);
    expect(group("commits")!.ids[0]).toBe(`commit:${sha}`);
    expect(group("people")!.ids).toContain("person:agent:claude");
    expect(group("symbols")!.ids).toContain("sym:src/auth/login.ts#login");
    expect(group("notes")!.ids.some((id) => id.startsWith("note:login-error-text"))).toBe(true);
    expect(group("cochange")!.ids).toContain("file:src/auth/store.ts");
    expect(hood.links).toContainEqual({ from: "person:agent:claude", to: `commit:${sha}`, rel: "co-authored" });
  });

  test("a commit links back to its files, symbols and authors; ids resolve from what a person types", async () => {
    const { repo, graph, sha } = await history();
    const v = view(graph, repo.root);
    expect(v.resolve(sha.slice(0, 7))).toBe(`commit:${sha}`);
    expect(v.resolve("src/auth/login.ts#login")).toBe("sym:src/auth/login.ts#login");
    expect(v.resolve("src/auth")).toBe("area:src/auth");
    expect(v.resolve("claude")).toBe("person:agent:claude");
    const hood = v.neighbourhood(`commit:${sha}`)!;
    expect(hood.focus.sub).toContain("with Claude");
    expect(hood.groups.find((g) => g.key === "files")!.ids).toEqual(["file:src/auth/login.ts"]);
    expect(hood.groups.find((g) => g.key === "people")!.ids).toEqual(["person:author@example.com", "person:agent:claude"]);
    expect(v.search("say rejected instead of invalid")[0]?.id).toBe(`commit:${sha}`);
    expect(v.neighbourhood("person:agent:claude")!.groups.find((g) => g.key === "commits")!.ids).toEqual([`commit:${sha}`]);
  });

  test("a session is matched to the commit it most likely made, and the match is marked inferred", async () => {
    const { repo, graph, sha } = await history();
    const at = Date.parse("2026-01-07T10:00:00Z");
    const s = session(repo.root, { started: at - 20 * 60_000, ended: at + 60_000, edited: [{ path: "src/auth/login.ts", ts: at - 60_000, count: 2 }] });
    const v = view(graph, repo.root, [s]);
    const commits = v.neighbourhood("session:s1")!.groups.find((g) => g.key === "commits")!;
    expect(commits).toMatchObject({ ids: [`commit:${sha}`], inferred: true });
    expect(v.neighbourhood(`commit:${sha}`)!.groups.find((g) => g.key === "sessions")!.ids).toEqual(["session:s1"]);
    const elsewhere = session(repo.root, { id: "s2", started: at - 20 * 60_000, ended: at + 60_000, edited: [{ path: "src/util/format.ts", ts: at, count: 1 }] });
    expect(view(graph, repo.root, [elsewhere]).neighbourhood("session:s2")!.groups.find((g) => g.key === "commits")).toBeUndefined();
  });

  test("synced pull requests join the files they change and the people who reviewed them", async () => {
    const { repo, graph } = await history();
    graph.db.run("INSERT INTO gh_pulls (number, title, state, author, updated_ts, additions, deletions, review_decision) VALUES (42, 'Retry login twice on 503', 'merged', 'octo', 1767787200, 12, 3, 'APPROVED')");
    graph.db.run("INSERT INTO gh_pull_files (number, path, additions, deletions) VALUES (42, 'src/auth/login.ts', 12, 3)");
    graph.db.run("INSERT INTO gh_reviews (id, number, author, state, submitted_ts) VALUES ('r1', 42, 'hubot', 'APPROVED', 1767787300)");
    const v = view(graph, repo.root);
    expect(v.neighbourhood("file:src/auth/login.ts")!.groups.find((g) => g.key === "prs")).toMatchObject({ ids: ["pr:42"], labels: { "pr:42": "merged, +12 −3" } });
    const pr = v.neighbourhood("pr:42")!;
    expect(pr.groups.find((g) => g.key === "people")).toMatchObject({ ids: ["person:gh:octo", "person:gh:hubot"], labels: { "person:gh:hubot": "approved" } });
    expect(v.resolve("#42")).toBe("pr:42");
    expect(v.neighbourhood("person:gh:hubot")!.groups.find((g) => g.key === "reviewed")!.ids).toEqual(["pr:42"]);
  });

  test("a saved review round-trips and shows up on every file it covered", async () => {
    const { repo, graph, sha } = await history();
    await repo.write("src/auth/login.ts", readFileSync(join(repo.root, "src/auth/login.ts"), "utf8").replace('"rejected user"', '"unknown user"'));
    const packet = await buildReview(graph, readNotes(repo.root, graph), []);
    const saved = saveReview(repo.root, packet, { verdict: "changes", comment: "Needs a test for the new message.", by: "Ada 2026-01-08", head: sha });
    expect(readFileSync(join(repo.root, ".sgx/.gitignore"), "utf8")).toContain("!reviews/**");
    const [read] = readReviews(repo.root);
    expect(read).toMatchObject({ slug: saved.slug, verdict: "changes", by: "Ada 2026-01-08", comment: "Needs a test for the new message.", files: ["src/auth/login.ts"], areas: ["src/auth"] });
    expect(read!.checks.notRun).toBeGreaterThan(0);
    expect(read!.body).toContain("**Change**");
    const v = view(graph, repo.root);
    expect(v.neighbourhood("file:src/auth/login.ts")!.groups.find((g) => g.key === "reviews")!.ids).toEqual([`review:${saved.slug}`]);
    expect(v.neighbourhood(`review:${saved.slug}`)!.groups.find((g) => g.key === "head")!.ids).toEqual([`commit:${sha}`]);
  });
});

describe("agent integration", () => {
  test("MCP exposes retrieval before the first note, honors overrides and attributes new notes", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    expect(offeredTools(repo.root, {}, "claude-code")).toEqual([...MCP_TOOLS]);
    expect(offeredTools(repo.root, {}, "codex-mcp-client")).toEqual([...MCP_TOOLS]);
    // A host without sgx hooks (opencode) is told to call brief and graph: it gets every tool.
    expect(offeredTools(repo.root, {}, "opencode")).toEqual([...MCP_TOOLS]);
    expect(offeredTools(repo.root, { SGX_MCP_TOOLS: "find,graph,nonsense" }, "claude-code")).toEqual(["find", "graph"]);
    const server = createV2Server(graph, { tools: MCP_TOOLS });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "claude-code", version: "2.1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    cleanups.push(async () => void (await client.close()));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOLS].sort());
    // Deferred tools would cost a ToolSearch turn and ~600 tokens per turn in Claude Code.
    expect(tools.every((t) => (t._meta as Record<string, unknown> | undefined)?.["anthropic/alwaysLoad"] === true)).toBe(true);
    const connect = async (name: string) => {
      const [sa, sb] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name, version: "1" });
      await Promise.all([createV2Server(graph).connect(sa), c.connect(sb)]);
      cleanups.push(async () => void (await c.close()));
      return { tools: (await c.listTools()).tools.map((t) => t.name), instructions: c.getInstructions() };
    };
    for (const name of ["claude-code", "codex-mcp-client", "opencode"]) {
      const connected = await connect(name);
      expect(connected.tools).toEqual([...MCP_TOOLS]);
      expect(connected.instructions).toContain("trace execution");
      expect(connected.instructions).toContain("start feature investigations with explore");
      expect(connected.instructions).toContain("batch exact files");
    }
    const batch = await client.callTool({ name: "read", arguments: { targets: ["src/auth/login.ts#login", "src/util/format.ts:2"] } });
    expect(batch.isError).toBeFalsy();
    expect(JSON.stringify(batch.content)).toContain("formatName");
    expect(JSON.stringify(batch.content)).toContain("function login");
    const feature = await client.callTool({ name: "explore", arguments: { query: "login" } });
    expect(feature.isError).toBeFalsy();
    expect(JSON.stringify(feature.content)).toContain("src/auth/login.ts");
    const traced = await client.callTool({ name: "trace", arguments: { query: "login", reverse: true } });
    expect(traced.isError).toBeFalsy();
    expect(JSON.stringify(traced.content)).toContain("login");
    const found = (await client.callTool({ name: "find", arguments: { query: "where does login save the session" } })).content as { text: string }[];
    expect(found[0]!.text).toContain("src/auth/login.ts");
    const wrote = await client.callTool({ name: "note", arguments: { kind: "gotcha", title: "Tokens collide within a millisecond", anchors: ["src/auth/login.ts#login"] } });
    expect((wrote.content as { text: string }[])[0]!.text).toContain("wrote .sgx/notes/tokens-collide-within-a-millisecond.md");
    expect(readNotes(repo.root)[0]!.by).toStartWith("claude ");
    expect(offeredTools(repo.root, {}, "claude-code")).toEqual([...MCP_TOOLS]);
    const graphText = (await client.callTool({ name: "graph", arguments: { node: "src/auth/login.ts" } })).content as { text: string }[];
    expect(graphText[0]!.text).toContain("Tokens collide within a millisecond");
    const bad = await client.callTool({ name: "graph", arguments: { node: "nothing-like-this-anywhere" } });
    expect(bad.isError).toBe(true);
    // A seeded copy answers at once, and every answer says it is a sibling's copy still catching up.
    const [na, nb] = InMemoryTransport.createLinkedPair();
    const nc = new Client({ name: "opencode", version: "1" });
    await Promise.all([createV2Server(graph, { notice: () => CATCHING_UP }).connect(na), nc.connect(nb)]);
    cleanups.push(async () => void (await nc.close()));
    for (const call of [{ name: "find", arguments: { query: "login" } }, { name: "graph", arguments: { node: "src/auth/login.ts" } }]) {
      expect(((await nc.callTool(call)).content as { text: string }[])[0]!.text).toEndWith(CATCHING_UP);
    }
  });

  test("init merges the hooks and MCP entry once, keeps what was there, and writes nothing on a dry run", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const self = { command: "/usr/local/bin/sgx", args: [] };
    await repo.write(".claude/settings.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] }] }, model: "opus" }));
    expect((await initV2(repo.root, { dryRun: true, self })).flatMap((r) => r.changes).length).toBe(5);
    expect(existsSync(join(repo.root, ".claude/commands/sgx.md"))).toBe(false);
    expect(JSON.parse(readFileSync(join(repo.root, ".claude/settings.json"), "utf8")).hooks.SessionStart).toBeUndefined();
    await initV2(repo.root, { self, codex: true });
    const settings = JSON.parse(readFileSync(join(repo.root, ".claude/settings.json"), "utf8"));
    expect(settings.model).toBe("opus");
    expect(settings.hooks.PreToolUse).toHaveLength(2);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe("/usr/local/bin/sgx hook");
    expect(JSON.parse(readFileSync(join(repo.root, ".mcp.json"), "utf8")).mcpServers.sgx).toEqual({ command: "/usr/local/bin/sgx", args: ["mcp"] });
    const command = readFileSync(join(repo.root, ".claude/commands/sgx.md"), "utf8");
    expect(command).toContain("!`/usr/local/bin/sgx status`");
    expect(command).toContain("allowed-tools: Bash(/usr/local/bin/sgx status:*)");
    expect(readFileSync(join(repo.root, ".codex/config.toml"), "utf8")).toContain("[mcp_servers.sgx]");
    expect(readFileSync(join(repo.root, ".agents/skills/sgx/SKILL.md"), "utf8")).toContain("Run `/usr/local/bin/sgx status`");
    expect((await initV2(repo.root, { self, codex: true })).flatMap((r) => r.changes)).toEqual([]);
    expect(mergeClaudeSettings(settings, self).changes).toEqual([]);
    // A matcher an older init wrote is widened in place; the user's own Bash entry is left alone.
    const ours = settings.hooks.PreToolUse.find((e: { hooks: { command: string }[] }) => e.hooks[0]!.command.endsWith("sgx hook"));
    ours.matcher = "Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch";
    const widened = mergeClaudeSettings(settings, self);
    expect(widened.changes).toEqual(["update hooks.PreToolUse matcher → Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch|Bash|Grep"]);
    expect(widened.settings.hooks.PreToolUse.map((e: { matcher: string }) => e.matcher)).toEqual(["Bash", "Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch|Bash|Grep"]);
    // So is the matcher of the release before Grep was added.
    ours.matcher = "Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch|Bash";
    expect(mergeClaudeSettings(settings, self).changes).toEqual(["update hooks.PreToolUse matcher → Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch|Bash|Grep"]);
    expect(mergeCodexToml(readFileSync(join(repo.root, ".codex/config.toml"), "utf8"), self).changes).toEqual([]);
  });

  test("/sgx: init leaves a command file that isn't sgx's alone, and eject removes only sgx's", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const self = { command: "sgx", args: [] };
    await repo.write(".claude/commands/sgx.md", "my own command\n");
    const results = await initV2(repo.root, { self });
    expect(results.find((r) => r.file === ".claude/commands/sgx.md")?.note).toContain("not sgx's");
    await ejectV2(repo.root);
    expect(readFileSync(join(repo.root, ".claude/commands/sgx.md"), "utf8")).toBe("my own command\n");
    await rm(join(repo.root, ".claude/commands/sgx.md"));
    await initV2(repo.root, { self });
    expect(readFileSync(join(repo.root, ".claude/commands/sgx.md"), "utf8")).toContain(COMMAND_MARK);
    expect((await ejectV2(repo.root)).find((r) => r.file === ".claude/commands/sgx.md")?.changes).toEqual(["/sgx"]);
    expect(existsSync(join(repo.root, ".claude/commands/sgx.md"))).toBe(false);
  });

  test("init --global wires the user's settings, /sgx and the user MCP server once; eject --global takes them out", async () => {
    const home = await mkdtemp(join(tmpdir(), "sgx-global-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const dirs = { claude: join(home, ".claude"), claudeJson: join(home, ".claude.json"), codex: join(home, ".codex"), home };
    await mkdir(dirs.claude, { recursive: true });
    await Bun.write(join(dirs.claude, "settings.json"), JSON.stringify({ model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } }));
    await mkdir(dirs.codex, { recursive: true });
    await Bun.write(join(dirs.codex, "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "other" }] }, { matcher: "startup|resume", hooks: [{ type: "command", command: "/usr/local/bin/sgx hook" }] }] } }));
    const calls: string[][] = [];
    // Stands in for `claude mcp add|remove`, writing what Claude Code would.
    const claude = (args: string[]) => {
      calls.push(args);
      const json = existsSync(dirs.claudeJson) ? JSON.parse(readFileSync(dirs.claudeJson, "utf8")) : {};
      json.mcpServers ??= {};
      if (args[1] === "add") json.mcpServers.sgx = { command: args[6], args: args.slice(7) };
      else delete json.mcpServers.sgx;
      writeFileSync(dirs.claudeJson, JSON.stringify(json));
      return 0;
    };
    const self = { command: "sgx", args: [] };
    expect((await initGlobal({ self, dirs, claude, dryRun: true })).flatMap((r) => r.changes)).toHaveLength(5);
    expect(calls).toEqual([]);
    await initGlobal({ self, dirs, claude, codex: true });
    const settings = JSON.parse(readFileSync(join(dirs.claude, "settings.json"), "utf8"));
    expect(settings.model).toBe("opus");
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe("sgx hook");
    expect(readFileSync(join(dirs.claude, "commands/sgx.md"), "utf8")).toContain("!`sgx status`");
    expect(calls).toEqual([["mcp", "add", "-s", "user", "sgx", "--", "sgx", "mcp"]]);
    const toml = readFileSync(join(dirs.codex, "config.toml"), "utf8");
    expect(toml).toContain("[mcp_servers.sgx]");
    // SessionStart's sgx hook was already in hooks.json, which Codex also reads, so it isn't added twice.
    expect(toml).not.toContain("hooks.SessionStart");
    expect(toml).toContain("[[hooks.UserPromptSubmit]]");
    expect(readFileSync(join(home, ".agents/skills/sgx/SKILL.md"), "utf8")).toContain("Run `sgx status`");
    expect(readFileSync(join(home, ".agents/skills/sgx/agents/openai.yaml"), "utf8")).toContain("allow_implicit_invocation: false");
    expect((await initGlobal({ self, dirs, claude, codex: true })).flatMap((r) => r.changes)).toEqual([]);
    // Without claude on PATH, init says what to run instead.
    await Bun.write(dirs.claudeJson, "{}");
    expect((await initGlobal({ self, dirs, claude: () => null })).find((r) => r.file === dirs.claudeJson)?.note).toBe("claude isn't on PATH; run claude mcp add -s user sgx -- sgx mcp");
    claude(["mcp", "add", "-s", "user", "sgx", "--", "sgx", "mcp"]);
    await ejectGlobal({ dirs, claude });
    const after = JSON.parse(readFileSync(join(dirs.claude, "settings.json"), "utf8"));
    expect(after).toEqual({ model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
    expect(existsSync(join(dirs.claude, "commands/sgx.md"))).toBe(false);
    expect(JSON.parse(readFileSync(dirs.claudeJson, "utf8")).mcpServers.sgx).toBeUndefined();
    expect(readFileSync(join(dirs.codex, "config.toml"), "utf8")).not.toContain("sgx");
    expect(JSON.parse(readFileSync(join(dirs.codex, "hooks.json"), "utf8"))).toEqual({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "other" }] }] } });
    expect(existsSync(join(home, ".agents/skills/sgx"))).toBe(false);
  });

  test("an installed package wires `sgx` or `bunx sgx.sh`, never a path into node_modules, and a re-run sees it", async () => {
    expect(isInstalled("/repo/node_modules/sgx.sh/src/cli.ts")).toBe(true);
    expect(isInstalled("/Users/x/.bun/install/cache/sgx.sh@0.1.0@@@1/src/cli.ts")).toBe(true);
    expect(isInstalled("/Users/x/workspace/sgx/src/cli.ts")).toBe(false);
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const self = { command: "bunx", args: ["sgx.sh"] };
    await initV2(repo.root, { self, codex: true });
    const settings = JSON.parse(readFileSync(join(repo.root, ".claude/settings.json"), "utf8"));
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe("bunx sgx.sh hook");
    expect((await initV2(repo.root, { self, codex: true })).flatMap((r) => r.changes)).toEqual([]);
    // A later run from a global install takes the bunx hook as its own and adds no second one.
    const global = mergeClaudeSettings(settings, { command: "sgx", args: [] });
    expect(global.changes).toEqual([]);
  });

  test("a Codex config wired before UserPromptSubmit gains that hook alone, and eject removes all three", async () => {
    const self = { command: "sgx", args: [] };
    const old = ['[[hooks.SessionStart]]', 'matcher = "startup|resume"', "", "[[hooks.SessionStart.hooks]]", 'type = "command"', 'command = "sgx hook"', "", "[[hooks.PreToolUse]]", 'matcher = "Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch"', "", "[[hooks.PreToolUse.hooks]]", 'type = "command"', 'command = "sgx hook"', ""].join("\n");
    const merged = mergeCodexToml(old, self);
    expect(merged.changes).toEqual(["add mcp_servers.sgx", "add hooks.UserPromptSubmit", "update hooks.PreToolUse matcher → Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch|Bash|Grep"]);
    expect(merged.toml).toContain('[[hooks.PreToolUse]]\nmatcher = "Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch|Bash|Grep"');
    expect(merged.toml).toContain('[[hooks.UserPromptSubmit]]\n\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "sgx hook"');
    expect(mergeCodexToml(merged.toml, self).changes).toEqual([]);
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    await repo.write(".codex/config.toml", `model = "gpt-5"\n\n${merged.toml}`);
    await ejectV2(repo.root, {});
    expect(readFileSync(join(repo.root, ".codex/config.toml"), "utf8")).toBe('model = "gpt-5"\n');
  });

  test("init --opencode adds the MCP server and the AGENTS.md instruction, and the plugin for opencode 1 and 2", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const self = { command: "/usr/local/bin/sgx", args: [] };
    await repo.write("AGENTS.md", "# Our rules\n\nUse pnpm.\n");
    const two = await initV2(repo.root, { self, claude: false, opencode: true, opencodeMajor: 2 });
    expect(JSON.parse(readFileSync(join(repo.root, "opencode.json"), "utf8")).mcp.sgx).toEqual({ type: "local", command: ["/usr/local/bin/sgx", "mcp"], enabled: true, timeout: 30000 });
    const agents = readFileSync(join(repo.root, "AGENTS.md"), "utf8");
    expect(agents).toStartWith("# Our rules\n\nUse pnpm.");
    expect(agents).toContain("The sgx MCP tools give the full note");
    expect(two.find((r) => r.file.endsWith("sgx-notes.js"))!.changes).toEqual(["add the plugin that appends notes to read, edit and write results"]);
    expect(readFileSync(join(repo.root, ".opencode/plugins/sgx-notes.js"), "utf8")).toContain('id: "sgx-notes"');
    expect(mergeAgentsMd(agents).changes).toEqual([]);
    expect(mergeOpencodeJson(JSON.parse(readFileSync(join(repo.root, "opencode.json"), "utf8")), self).changes).toEqual([]);
    await initV2(repo.root, { self, claude: false, opencode: true, opencodeMajor: 1 });
    const plugin = readFileSync(join(repo.root, ".opencode/plugins/sgx-notes.js"), "utf8");
    expect(plugin).toContain('"tool.execute.after"');
    expect(plugin).toContain('import { spawnSync } from "node:child_process"');
  });

  test("the opencode 2 plugin appends a file's notes to a read result, once per session", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    writeNote(repo.root, graph, { kind: "gotcha", title: "store.clear drops every session", anchors: ["src/auth/store.ts"], body: "logout clears all sessions." });
    await initV2(repo.root, { self: { command: process.execPath, args: [join(import.meta.dir, "..", "cli.ts")] }, claude: false, opencode: true, opencodeMajor: 2 });
    const plugin = (await import(join(repo.root, ".opencode/plugins/sgx-notes.js"))).default;
    let after: ((e: any) => void) | undefined;
    await plugin.setup({ location: { directory: repo.root }, tool: { hook: async (name: string, fn: (e: any) => void) => void (name === "execute.after" && (after = fn)) } });
    const event = (tool: string, input: object, content: unknown) => ({ tool, sessionID: "oc1", id: "c1", input, status: "completed", result: { content } });
    const read = event("read", { filePath: join(repo.root, "src/auth/store.ts") }, "1: export const store = {");
    after!(read);
    expect(read.result.content).toContain("<sgx-notes>");
    expect(read.result.content).toContain("store.clear drops every session");
    // A patch names its files in the text; content given as parts gets one more text part.
    const patch = { ...event("apply_patch", { patchText: "*** Begin Patch\n*** Update File: src/auth/store.ts\n*** End Patch" }, [{ type: "text", text: "done" }]), sessionID: "oc2" };
    after!(patch);
    expect((patch.result.content as { text: string }[]).map((c) => c.text)).toEqual(["done", expect.stringContaining("store.clear drops every session")]);
    // Session oc1 has seen the note already.
    const again = event("read", { filePath: "src/auth/store.ts" }, "x");
    after!(again);
    expect(again.result.content).toBe("x");
  });

  test("eject takes out exactly what init put in", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const self = { command: "/usr/local/bin/sgx", args: [] };
    await repo.write(".claude/settings.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] }] } }));
    await repo.write(".codex/config.toml", '[profile]\nmodel = "x"\n');
    await repo.write("AGENTS.md", "# Our rules\n\nUse pnpm.\n");
    await repo.write(".mcp.json", JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    await initV2(repo.root, { self, codex: true, opencode: true, opencodeMajor: 1 });
    await ejectV2(repo.root);
    const settings = JSON.parse(readFileSync(join(repo.root, ".claude/settings.json"), "utf8"));
    expect(settings.hooks).toEqual({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] }] });
    expect(JSON.parse(readFileSync(join(repo.root, ".mcp.json"), "utf8"))).toEqual({ mcpServers: { other: { command: "x" } } });
    expect(readFileSync(join(repo.root, ".codex/config.toml"), "utf8")).toBe('[profile]\nmodel = "x"\n');
    expect(readFileSync(join(repo.root, "AGENTS.md"), "utf8")).toBe("# Our rules\n\nUse pnpm.\n");
    expect(JSON.parse(readFileSync(join(repo.root, "opencode.json"), "utf8"))).toEqual({ mcp: {} });
    expect(existsSync(join(repo.root, ".opencode/plugins/sgx-notes.js"))).toBe(false);
    expect(existsSync(join(repo.root, ".agents/skills/sgx"))).toBe(false);
  });

  test("init replaces v1's hooks and the side-by-side sgx-v2 entry, and leaves other hooks alone", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const self = { command: "/usr/local/bin/sgx", args: [] };
    const v1 = (sub: string) => ({ hooks: [{ type: "command", command: `/usr/local/bin/bun /x/src/cli.ts ${sub}` }] });
    await repo.write(".claude/settings.json", JSON.stringify({ hooks: { SessionStart: [v1("hook session-start --transparent"), v1("v2 hook")], PostToolUse: [v1("hook post-edit")], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] }] } }));
    await repo.write(".mcp.json", JSON.stringify({ mcpServers: { "sgx-v2": { command: "x", args: ["v2", "mcp"] } } }));
    await initV2(repo.root, { self });
    const settings = JSON.parse(readFileSync(join(repo.root, ".claude/settings.json"), "utf8"));
    expect(settings.hooks.SessionStart).toEqual([{ hooks: [{ type: "command", command: "/usr/local/bin/sgx hook" }] }]);
    expect(settings.hooks.PostToolUse).toBeUndefined();
    expect(settings.hooks.PreToolUse[0]).toEqual({ matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] });
    expect(Object.keys(JSON.parse(readFileSync(join(repo.root, ".mcp.json"), "utf8")).mcpServers)).toEqual(["sgx"]);
  });

  test("a Codex patch counts as touching every file it names", async () => {
    expect(touchedPaths({ input: "*** Begin Patch\n*** Update File: src/auth/login.ts\n@@\n*** Add File: src/x.ts\n*** End Patch" })).toEqual(["src/auth/login.ts", "src/x.ts"]);
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    writeNote(repo.root, graph, { kind: "rule", title: "login validates before it stores", anchors: ["src/auth/login.ts#login"] });
    const out = await handleHook(graph, { hook_event_name: "PreToolUse", session_id: "cx", tool_name: "apply_patch", tool_input: { input: "*** Begin Patch\n*** Update File: src/auth/login.ts\n*** End Patch" } }, { home: await emptyHome() });
    expect(out?.hookSpecificOutput.additionalContext).toContain("login validates before it stores");
  });

  test("distill keeps well-formed notes on files the session touched and drops the rest", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const s: SessionView = { id: "abcdef123456", agent: "claude", file: "", cwd: repo.root, worktree: "", branch: "main", started: 1, ended: 2, intent: "make login errors clearer", prompts: 1, edited: [{ path: "src/auth/login.ts", ts: 1, count: 2 }], reads: 0, read: [], commands: [{ ts: 1, cmd: "bun test tests/login.ts", ok: false, kind: "test", scope: [] }, { ts: 2, cmd: "bun test tests/login.ts", ok: true, kind: "test", scope: [] }], outcome: "Changed the message; the CLI test matched the old text.", subagents: 0, events: [{ ts: 1, kind: "prompt", text: "make login errors clearer" }], state: "ended" };
    let seen = "";
    const fake: Completer = {
      model: "fake-model",
      async complete(_system, prompt) {
        seen = prompt;
        return 'Here you go: {"notes":[{"kind":"gotcha","title":"The login test matches the error text","body":"Changing the message breaks tests/login.ts.","anchors":["src/auth/login.ts#login","src/elsewhere.ts"]},{"kind":"memo","title":"not a kind"}]}';
      },
    };
    const r = await distill(graph, s, [], fake, { now: new Date("2026-10-18T00:00:00Z") });
    expect(seen).toContain("FAILED bun test tests/login.ts");
    expect(seen).toContain("- src/auth/login.ts#login");
    expect(r.written.map((n) => [n.kind, n.title, n.status, n.by])).toEqual([["gotcha", "The login test matches the error text", "proposed", "claude abcdef12, drafted by fake-model 2026-10-18"]]);
    expect(r.written[0]!.anchors.map((a) => a.path + (a.qualname ? `#${a.qualname}` : ""))).toEqual(["src/auth/login.ts#login"]);
    expect(r.rejected.join("\n")).toContain("src/elsewhere.ts");
    expect(r.rejected.join("\n")).toContain('unknown kind "memo"');
    expect(parseDrafts("no json here", new Set()).rejected).toEqual(["the model did not return JSON"]);
  });
});

describe("bringing v1 forward", () => {
  test("v1 notes and map decisions become v2 notes on the same symbols, once", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const handle = graph.stmt<{ handle: string }, []>("SELECT s.handle FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = 'src/auth/login.ts' AND s.qualname = 'login'").get()!.handle;
    graph.db.run("INSERT INTO notes (handle, text, author, created_ts, body_hash_at) VALUES (?, 'Retries twice on 503. The gateway drops the first.', 'tim', 1767225600000, '')", [handle]);
    graph.db.run("INSERT INTO map_nodes (scope, id, label, kind, note, options_json, chosen, created_by, created_ts, updated_ts) VALUES ('', 'n9', 'Session store', 'decision', 'Where sessions live.', '[\"Memory\",\"Redis\"]', 'Redis', 'human', 1767225600000, 1767225600000)");
    graph.db.run("INSERT INTO map_anchors (scope, node, kind, target) VALUES ('', 'n9', 'file', 'src/auth/store.ts')");
    graph.db.run("INSERT INTO map_nodes (scope, id, label, kind, note, created_ts, updated_ts) VALUES ('', 'n10', 'Cache or not?', 'decision', '', 1767225600000, 1767225600000)");
    const r = importV1(graph);
    expect(r.written.map((n) => [n.kind, n.status, n.title])).toEqual([
      ["gotcha", "accepted", "Retries twice on 503."],
      ["decision", "accepted", "Session store"],
      ["question", "proposed", "Cache or not?"],
    ]);
    expect(r.written[0]!.anchors[0]).toMatchObject({ path: "src/auth/login.ts", qualname: "login" });
    expect(r.written[1]!.body).toContain("Decision: Redis.");
    expect(r.written[1]!.anchors).toEqual([{ path: "src/auth/store.ts" }]);
    expect(importV1(graph).written).toEqual([]);
  });
});

describe("round three", () => {
  test("replacing a note retires the old one and links them; editing anchors re-pins them", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const { note: old } = writeNote(repo.root, graph, { kind: "decision", title: "Sessions live in memory", anchors: ["src/auth/store.ts"], status: "accepted" });
    const { note, retired } = supersedeNote(repo.root, graph, old.slug, { kind: "decision", title: "Sessions live in Redis", body: "Restarts lost sessions.", anchors: ["src/auth/store.ts"], status: "accepted" });
    expect(retired.status).toBe("retired");
    expect(note.supersedes).toBe(old.slug);
    const edited = updateNote(repo.root, graph, note.slug, { anchors: ["src/auth/login.ts#login"], title: "Sessions live in Redis, keyed by token" });
    expect(edited.anchors[0]).toMatchObject({ path: "src/auth/login.ts", qualname: "login" });
    expect(edited.anchors[0]!.hash).toMatch(/^[0-9a-z]{8}$/);
    expect(() => updateNote(repo.root, graph, note.slug, { title: "  " })).toThrow("a note needs a title");
    expect(readFileSync(join(repo.root, ".sgx/v2/notes-index.md"), "utf8")).toContain("Sessions live in Redis, keyed by token");
  });

  test("a handoff, a digest and the gaps come from the same session and notes", async () => {
    const { repo, graph } = await (async () => {
      const r = await fixtureWithHistory();
      cleanups.push(r.cleanup);
      return { repo: r, graph: await indexed(r) };
    })();
    writeNote(repo.root, graph, { kind: "question", title: "Should tokens expire?", anchors: ["src/auth/login.ts#login"] });
    const now = Date.now();
    const s: SessionView = { id: "abcdef123456", agent: "codex", file: "", cwd: repo.root, worktree: "", branch: "feature", started: now - 3600_000, ended: now - 60_000, intent: "add token expiry\nmore detail", prompts: 1, edited: [{ path: "src/auth/login.ts", ts: now - 120_000, count: 3 }], reads: 2, read: [], commands: [{ ts: now - 100_000, cmd: "bun test tests", ok: false, kind: "test", scope: ["tests"] }], outcome: "Added expiry; the test still fails.", subagents: 0, events: [{ ts: now - 3600_000, kind: "prompt", text: "add token expiry" }], state: "ended" };
    const data = buildHandoff(graph, s, readNotes(repo.root));
    expect(data).toMatchObject({ testedAfterLastEdit: false, areas: ["src/auth"], questions: [{ title: "Should tokens expire?" }] });
    expect(data.symbols).toEqual(["validate", "login", "logout"]);
    const h = renderHandoff(data);
    expect(h).toStartWith("# Handoff: add token expiry");
    expect(h).toContain("`src/auth/login.ts` (3 edits)");
    expect(h).toContain("FAILED: `bun test tests`");
    expect(h).toContain("No passing test run after the last code edit.");
    expect(h).toContain("- Should tokens expire?");
    expect(h).toContain("sgx brief src/auth/login.ts");
    const atlas = buildAtlas(graph, readNotes(repo.root), [s]);
    const d = buildDigest(graph, atlas, readNotes(repo.root), [s], [], 7, now);
    expect(d.sessions).toEqual([{ agent: "codex", count: 1, working: 0, edited: 1 }]);
    expect(d.questions.map((q) => q.title)).toEqual(["Should tokens expire?"]);
    expect(renderDigest(d)).toContain("- codex: 1 session, 1 file edited");
    const gaps = knowledgeGaps(atlas, readNotes(repo.root));
    expect(gaps.map((g) => g.key)).not.toContain("src/auth");
    // Each auth tweak touched login.ts and store.ts: one commit per tweak in the area, not two.
    const commits = graph.stmt<{ n: number }, []>("SELECT count(DISTINCT c.sha) AS n FROM commits c JOIN commit_files cf ON cf.sha = c.sha WHERE cf.path LIKE 'src/auth/%'").get()!.n;
    const jan = buildDigest(graph, atlas, readNotes(repo.root), [], [], 7, Date.parse("2026-01-07T00:00:00Z"));
    expect(jan.areas.find((a) => a.key === "src/auth")?.commits).toBe(commits);
    expect(commits).toBe(4);
  });

  test("an explained answer sends only what ask found and lists only the sources it cites", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    writeNote(repo.root, graph, { kind: "decision", title: "Sessions are stored once per login", anchors: ["src/auth/login.ts#login"], body: "A retry once created two sessions." });
    const notes = readNotes(repo.root, graph);
    const a = await ask(graph, buildAtlas(graph, notes, []), notes, [], "how does login store sessions");
    let prompt = "";
    const e = await explain(a, { model: "fake", complete: async (_s, p) => ((prompt = p), "Once per login [1].") });
    expect(prompt).toContain("[1] decision Sessions are stored once per login");
    expect(prompt).toContain("src/auth/login.ts");
    expect(e.sources.map((x) => x.n)).toEqual([1]);
    expect(e.text).toBe("Once per login [1].");
  });

  test("a neighbourhood renders as a Mermaid flowchart with labelled edges", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const notes = readNotes(repo.root, graph);
    const view = new GraphView({ graph, notes, reviews: [], sessions: [], atlas: buildAtlas(graph, notes, []) });
    const m = renderMermaid(view.neighbourhood("file:src/auth/login.ts")!);
    expect(m).toStartWith("flowchart LR\n");
    expect(m).toContain('"file: src/auth/login.ts"');
    expect(m).toContain('-->|"What it defines"|');
  });
});

describe("the relay", () => {
  test("clones of one repository see each other's working sessions, not their own, and a token is enforced", async () => {
    const { relayHandler, joinRelay, syncRelay, teammates, relayTouch } = await import("./relay.ts");
    const repo = await fixtureWithHistory();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const handler = relayHandler({ token: "t0k" });
    const fetchVia = (async (url: string | URL | Request, init?: RequestInit) => handler(new Request(url, init))) as typeof fetch;
    expect((await handler(new Request("http://relay/v1/sessions?repo=x"))).status).toBe(401);
    joinRelay(repo.root, "http://relay:4830/ignored", { token: "t0k" });
    const now = Date.now();
    const mine: SessionView = { id: "mine1", agent: "claude", file: "", cwd: repo.root, worktree: "", branch: "main", started: now - 60_000, ended: now, intent: "fix login", prompts: 1, edited: [{ path: "src/auth/login.ts", ts: now, count: 1 }], reads: 0, read: [], commands: [], outcome: "", subagents: 0, events: [], state: "working" };
    const { repoId } = await import("./relay.ts");
    const teammate = { repo: repoId(repo.root), client: "other-clone", sessions: [{ id: "theirs1", agent: "codex", person: "sam", branch: "feature/expiry", intent: "add token expiry", state: "working", ended: now, areas: ["src/auth"], files: ["src/auth/login.ts"], symbols: ["src/auth/login.ts#login"] }] };
    await handler(new Request("http://relay/v1/sessions", { method: "POST", headers: { authorization: "Bearer t0k" }, body: JSON.stringify(teammate) }));
    const cache = await syncRelay(graph, [mine], "tim", { fetch: fetchVia, now });
    expect(cache?.error).toBeUndefined();
    expect(cache!.sessions.map((s) => s.id)).toEqual(["theirs1"]);
    expect(teammates(repo.root, now)[0]).toMatchObject({ person: "sam", state: "working" });
    expect(relayTouch(repo.root, "src/auth/login.ts", now)).toContain("sam's codex agent is editing src/auth/login.ts right now on feature/expiry");
    expect(relayTouch(repo.root, "src/auth/login.ts", now + 11 * 60_000)).toBe("");
    const all = (await (await handler(new Request(`http://relay/v1/sessions?repo=${teammate.repo}`, { headers: { authorization: "Bearer t0k" } }))).json()) as { sessions: { id: string }[] };
    expect(all.sessions.map((s) => s.id).sort()).toEqual(["mine1", "theirs1"]);
  });
});

describe("commits linked to symbols", () => {
  test("each commit's hunks land on the symbols they changed, once", async () => {
    const { linkCommits } = await import("./commit-links.ts");
    const repo = await fixtureWithHistory();
    cleanups.push(repo.cleanup);
    const graph = await indexed(repo);
    const first = await linkCommits(graph);
    expect(first).toBeGreaterThan(0);
    expect(await linkCommits(graph)).toBe(0);
    const notes = readNotes(repo.root, graph);
    const view = new GraphView({ graph, notes, reviews: [], sessions: [], atlas: buildAtlas(graph, notes, []) });
    // The fixture's tweaks append to the file, so they land on its module symbol.
    const handle = graph.stmt<{ handle: string }, []>("SELECT s.handle FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = 'src/auth/login.ts' AND s.kind = 'module'").get()!.handle;
    expect(view.commitsOfSymbol(handle).map((c) => c.subject)).toEqual(expect.arrayContaining(["auth tweak 1", "auth tweak 2", "auth tweak 3"]));
  });
});
