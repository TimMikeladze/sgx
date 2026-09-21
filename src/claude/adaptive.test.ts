import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fixtureWithHistory, GIT_ENV, type TempRepo } from "../../test/helpers/repo.ts";
import { main } from "../cli.ts";
import { agentCommand, selfCommand } from "./init.ts";
import { loadState, observeCall, recordCall, WIDE_FILES, WIDE_PROMPT } from "./adaptive.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function repo(): Promise<TempRepo> {
  const r = await fixtureWithHistory();
  cleanups.push(() => r.cleanup());
  return r;
}

const CLI = join(import.meta.dir, "..", "cli.ts");

async function hook(root: string, which: string, input: unknown): Promise<string> {
  const proc = Bun.spawn([process.execPath, CLI, "hook", which, "--auto"], {
    cwd: root,
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...GIT_ENV, CLAUDE_PROJECT_DIR: undefined, SGX_START_MAP_BUDGET: undefined, SGX_TRANSPARENT_SEARCH_HITS: undefined },
  });
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return out;
}

test("a prompt about the whole repository is wide; a narrow one is not", () => {
  for (const p of ["List every place that writes to tool_calls", "audit error handling in src/harness", "which modules open the graph?", "find all callers of guard"]) {
    expect(WIDE_PROMPT.test(p)).toBe(true);
  }
  for (const p of ["Fix the failing test in guard.test.ts", "Rename TWIN_WINDOW_MS", "Why does claimEvent return false here?"]) {
    expect(WIDE_PROMPT.test(p)).toBe(false);
  }
});

test("a session turns wide after enough distinct files or searches, once", () => {
  expect(observeCall({ kind: "shell", command: "sed -n 1,40p src/a.ts" })).toEqual({ file: "src/a.ts" });
  expect(observeCall({ kind: "shell", command: "cd src && grep -rn x ." })).toEqual({ search: true });
  const state = { files: [] as string[], searches: 0, wide: false, told: false };
  for (let i = 0; i < WIDE_FILES - 1; i++) expect(recordCall(state, { kind: "read", path: `src/${i}.ts` })).toBe(false);
  // The same file again is not another file.
  expect(recordCall(state, { kind: "read", path: "src/0.ts" })).toBe(false);
  expect(recordCall(state, { kind: "read", path: "src/new.ts" })).toBe(true);
  expect(recordCall(state, { kind: "read", path: "src/later.ts" })).toBe(false);
  expect(state.wide).toBe(true);
});

test("auto hooks: narrow sessions get nothing; a wide one gets the note once, then the classic read rule", async () => {
  const r = await repo();
  await main(["index", "--root", r.root], () => {});
  // Nothing at session start, and nothing for a narrow prompt.
  expect((await hook(r.root, "session-start", { session_id: "a1", source: "startup" })).trim()).toBe("");
  expect((await hook(r.root, "prompt", { session_id: "a1", prompt: "Fix the bug in login" })).trim()).toBe("");
  // A wide prompt: the note, once.
  const wide = await hook(r.root, "prompt", { session_id: "a2", prompt: "List every function that calls validate" });
  expect(wide).toContain("sgx show @handle");
  expect((await hook(r.root, "prompt", { session_id: "a2", prompt: "and every caller of login" })).trim()).toBe("");
  expect(loadState(r.root, "a2").wide).toBe(true);

  // Activity: the fifth distinct file read tips the session, and the note rides on that call.
  const files = ["src/auth/login.ts", "src/auth/session.ts", "src/util.ts", "src/index.ts", "README.md"];
  const outs: string[] = [];
  for (const [i, f] of files.entries()) {
    outs.push(await hook(r.root, "pre-tool", { session_id: "a3", tool_use_id: `u${i}`, tool_name: "Read", tool_input: { file_path: join(r.root, f), offset: 1, limit: 20 } }));
  }
  expect(outs.slice(0, 4).every((o) => o === "")).toBe(true);
  expect(JSON.parse(outs[4]!).hookSpecificOutput.additionalContext).toContain("sgx search <text>");
  // A twin hook's copy of the same call is not counted again, and the note is not repeated.
  expect(await hook(r.root, "pre-tool", { session_id: "a3", tool_use_id: "u4", tool_name: "Read", tool_input: { file_path: join(r.root, files[4]!), offset: 1, limit: 20 } })).toBe("");
});

test("init --claude --auto: hooks only, the prompt hook included, and it switches an existing mode", async () => {
  const r = await repo();
  await main(["init", "--claude", "--transparent", "--root", r.root], () => {});
  const out: string[] = [];
  expect(await main(["init", "--claude", "--auto", "--root", r.root], (t) => out.push(t))).toBe(0);
  expect(out[0]).toContain("switched to auto mode");
  const text = await readFile(join(r.root, ".claude", "settings.json"), "utf8");
  expect(text).toContain("hook pre-tool --auto");
  expect(text).toContain("hook session-start --auto");
  expect(text).toContain("hook prompt --auto");
  expect(text).not.toContain("--transparent");
  expect(await Bun.file(join(r.root, ".mcp.json")).exists()).toBe(false);
});

test("an sgx call that never ran is named with the form that works; one that ran is not", async () => {
  const r = await repo();
  const failed = await hook(r.root, "post-shell", {
    tool_name: "Bash",
    tool_input: { command: 'SGX="/x/bun /x/cli.ts"; $SGX search jevlang | head' },
    tool_response: { stdout: "", stderr: "(eval):1: no such file or directory: /x/bun /x/cli.ts" },
  });
  const context = JSON.parse(failed).hookSpecificOutput.additionalContext;
  expect(context).toContain("That sgx call never ran: (eval):1: no such file or directory");
  expect(context).toContain("not through a shell variable");
  // Logged for `sgx improve`: no sgx process started, so telemetry never saw it.
  const logged = (await readFile(join(r.root, ".sgx", "launch.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  expect(logged).toHaveLength(1);
  expect(logged[0].error).toContain("no such file or directory");
  const ran = await hook(r.root, "post-shell", { tool_name: "Bash", tool_input: { command: "sgx search nothing-here" }, tool_response: { stdout: "search \"nothing-here\" · no matches", stderr: "" } });
  expect(ran).toBe("");
  const other = await hook(r.root, "post-shell", { tool_name: "Bash", tool_input: { command: "cat missing.txt" }, tool_response: { stdout: "", stderr: "cat: missing.txt: No such file or directory" } });
  expect(other).toBe("");
});

test("agents are told plain `sgx` only when the sgx on PATH is this one", () => {
  expect(agentCommand(null)).toEqual(selfCommand());
  expect(agentCommand("/usr/bin/true")).toEqual(selfCommand());
  expect(agentCommand(join(import.meta.dir, "..", "..", "package.json"))).toEqual({ command: "sgx", args: [] });
});

test("output that only quotes a launch error is not a failed sgx call", async () => {
  const r = await repo();
  const out = await hook(r.root, "post-shell", { tool_name: "Bash", tool_input: { command: "echo test | sgx hook post-shell" }, tool_response: { stdout: '{"additionalContext":"That sgx call never ran: zsh:1: no such file or directory: /a/cli.ts"}', stderr: "" } });
  expect(out).toBe("");
});
