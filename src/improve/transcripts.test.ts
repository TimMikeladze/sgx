import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalTool, scanTranscripts } from "./transcripts.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

/** opencode's store as 1.x writes it: sessions by directory, tool parts as JSON. */
function opencodeStore(home: string, root: string): void {
  const dir = join(home, ".local", "share", "opencode");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "opencode.db"));
  db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_updated INTEGER NOT NULL)");
  db.exec("CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)");
  db.run("INSERT INTO session VALUES ('ses_here', ?, 2), ('ses_other', '/elsewhere', 3)", [root]);
  const part = (id: string, session: string, data: unknown) => db.run("INSERT INTO part VALUES (?, ?, 1, ?)", [id, session, JSON.stringify(data)]);
  part("p1", "ses_here", { type: "tool", tool: "bash", state: { status: "completed", input: { command: "grep -rn login src" }, output: "x".repeat(400) } });
  part("p2", "ses_here", { type: "tool", tool: "read", state: { status: "completed", input: { filePath: `${root}/src/a.ts`, offset: 10, limit: 20 }, output: "y".repeat(80) } });
  part("p3", "ses_here", { type: "tool", tool: "sgx_outline", state: { status: "completed", input: { path: "src" }, output: "z" } });
  part("p4", "ses_here", { type: "text", text: "not a tool" });
  part("p5", "ses_other", { type: "tool", tool: "bash", state: { input: { command: "ls" }, output: "" } });
  db.close();
}

/** One fx session log: a session_started event naming the workspace, then committed turns. */
function fxSession(home: string, id: string, root: string): void {
  const dir = join(home, ".fx", "sessions", id);
  mkdirSync(dir, { recursive: true });
  const events = [
    { kind: "session_started", timestamp_ms: 1, payload: { id, workspace_root: root } },
    {
      kind: "history_turn_committed",
      timestamp_ms: 2,
      payload: {
        turn: {
          execution: {
            tool_steps: [
              {
                tool_calls: [{ id: "c1", name: "run_command", arguments_json: JSON.stringify({ command: "cat src/a.ts" }) }],
                tool_results: [{ tool_call_id: "c1", output: "w".repeat(120) }],
              },
            ],
          },
        },
      },
    },
  ];
  writeFileSync(join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
}

test("opencode and fx sessions in this repository are read, their tool names mapped to Claude Code's", async () => {
  const home = temp("sgx-home-");
  const root = temp("sgx-root-");
  opencodeStore(home, root);
  fxSession(home, "fx1", root);
  fxSession(home, "fx2", "/some/other/repo");

  const scan = await scanTranscripts(root, { home });
  expect(scan.agents).toEqual(expect.arrayContaining(["opencode", "fx"]));
  const byAgent = (a: string) => scan.calls.filter((c) => c.agent === a).map((c) => ({ tool: c.tool, input: c.input, resultChars: c.resultChars, ranged: c.ranged }));
  expect(byAgent("opencode")).toEqual([
    { tool: "Bash", input: "grep -rn login src", resultChars: 400, ranged: undefined },
    { tool: "Read", input: `${root}/src/a.ts`, resultChars: 80, ranged: true },
    { tool: "mcp__sgx__outline", input: "src", resultChars: 1, ranged: undefined },
  ]);
  expect(byAgent("fx")).toEqual([{ tool: "Bash", input: "cat src/a.ts", resultChars: 120, ranged: undefined }]);
  expect(scan.sessions).toBe(2);
});

test("tool names: opencode's and fx's map to one vocabulary; unknown names pass through", () => {
  expect(["bash", "run_command", "read_file", "grep_files", "glob", "edit_file"].map(canonicalTool)).toEqual(["Bash", "Bash", "Read", "Grep", "Glob", "Edit"]);
  expect(canonicalTool("sgx_search")).toBe("mcp__sgx__search");
  expect(canonicalTool("webfetch")).toBe("webfetch");
});

test("fx 0.0.10+ logs (session.json and v2 events), recorded from a real run, are read", async () => {
  const { cpSync, readFileSync: read } = await import("node:fs");
  const home = temp("sgx-home-");
  const root = temp("sgx-root-");
  const dir = join(home, ".fx", "sessions", "2WlBu0klD8OE");
  cpSync(join(import.meta.dir, "..", "..", "test", "fixtures", "fx", "v2"), dir, { recursive: true });
  for (const f of ["session.json", "events.jsonl"]) writeFileSync(join(dir, f), read(join(dir, f), "utf8").replaceAll("/WORKSPACE", root));

  const scan = await scanTranscripts(root, { home });
  const fx = scan.calls.filter((c) => c.agent === "fx");
  // The model's first call had malformed arguments; the second ran the grep the guard denied.
  expect(fx.map((c) => [c.tool, c.input, c.resultChars])).toEqual([
    ["Bash", "{}", 208],
    ["Bash", "grep -rn 'async function runTask' src/harness", 1518],
  ]);
});
