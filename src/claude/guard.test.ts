import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, guardMode, normalise, segments, type CodeIndex } from "./guard.ts";
import { postTool, traceLine } from "./trace.ts";

const root = mkdtempSync(join(tmpdir(), "sgx-guard-"));
/** `src/` holds indexed code; `docs/` and `node_modules/` do not. */
const index: CodeIndex = {
  file: (rel) => ({ "src/cli.ts": 900, "src/small.ts": 40 })[rel] ?? null,
  dir: (rel) => rel === "" || rel === "src" || rel.startsWith("src/"),
};
const shell = (command: string) => decide({ kind: "shell", command }, root, index).action;

test("a search or read over indexed code is redirected; work and unindexed paths are not", () => {
  expect(shell("grep -rn runTask src")).toBe("deny");
  expect(shell("rg runTask")).toBe("deny"); // no path: where the shell stands, the repository
  expect(shell("sed -n '1,40p' src/cli.ts")).toBe("deny");
  expect(shell("ls src && cat src/cli.ts | head -20")).toBe("deny");
  expect(shell(`cd ${root} && find src -name '*.ts'`)).toBe("deny");

  // Anything that is work makes the whole line work.
  expect(shell("bun test src && git status")).toBe("allow");
  expect(shell("git ls-files | grep cli")).toBe("allow");
  // A piped grep filters the previous output, not the repository.
  expect(shell("sed -n '1,9p' docs/spec.md | grep hook")).toBe("allow");
  expect(shell("cat docs/spec.md | grep -n hook src")).toBe("deny");
  expect(shell("sed -i 's/a/b/' src/cli.ts")).toBe("allow");
  expect(shell("grep foo src/cli.ts > out.txt")).toBe("allow");
  // What sgx does not index stays the shell's.
  expect(shell("grep -n foo node_modules/x/index.js")).toBe("allow");
  expect(shell("cat docs/guide.md")).toBe("allow");
  expect(shell("grep -r x /tmp")).toBe("allow");
});

test("the deny names the sgx equivalent and a CLI form that always gets through", () => {
  const d = decide({ kind: "shell", command: "grep -rn runTask src" }, root, index, "sgx");
  expect(d.reason).toContain("find runTask");
  expect(d.reason).toContain("`sgx find runTask`");
  expect(shell("sgx find runTask")).toBe("allow");
});

test("each client's tool names normalise to the same call", () => {
  expect(normalise("Bash", { command: "rg x" })).toEqual({ kind: "shell", command: "rg x" });
  expect(normalise("shell", { command: ["bash", "-lc", "rg x"] })).toEqual({ kind: "shell", command: "rg x" });
  expect(normalise("grep", { pattern: "x", path: "src" })).toEqual({ kind: "search", path: "src", pattern: "x" });
  expect(normalise("read", { filePath: "src/cli.ts" })).toEqual({ kind: "read", path: "src/cli.ts", ranged: false });

  // A read is never denied — an edit needs one — but a whole large file earns a nudge.
  expect(decide(normalise("Read", { file_path: "src/cli.ts" }), root, index).action).toBe("nudge");
  expect(decide(normalise("Read", { file_path: "src/cli.ts", offset: 10, limit: 20 }), root, index).action).toBe("allow");
  expect(decide(normalise("Read", { file_path: "src/small.ts" }), root, index).action).toBe("allow");
  expect(decide(normalise("Grep", { pattern: "x", path: "src" }), root, index).action).toBe("deny");
});

test("the mode comes from the flag, then the environment; SGX_DISABLE wins", () => {
  expect(guardMode(undefined, {})).toBe("deny");
  expect(guardMode(undefined, { SGX_GUARD: "nudge" })).toBe("nudge");
  expect(guardMode("off", { SGX_GUARD: "nudge" })).toBe("off");
  expect(guardMode("deny", { SGX_DISABLE: "1" })).toBe("off");
  expect(segments(`grep "a b" 'c;d' && ls`).map((w) => [...w])).toEqual([["grep", "a b", "c;d"], ["ls"]]);
  expect(segments("ls | grep x || true").map((w) => w.piped ?? false)).toEqual([false, true, false]);
});

test("the trace names sgx's calls and nothing else, and only when it is on", () => {
  const line = traceLine("mcp__sgx__outline", { paths: ["src/claude"] }, [{ type: "text", text: "src/claude/ · 7 files · outline ~1.1k tok\n@a fn x" }]);
  expect(line).toMatch(/^sgx outline src\/claude → src\/claude\/ · 7 files · outline ~1\.1k tok · ~\d+ tok$/);
  expect(traceLine("Bash", { command: "ls" }, "x")).toBeNull();

  const prev = process.env.SGX_TRACE;
  try {
    process.env.SGX_TRACE = "0";
    expect(postTool(root, { tool_name: "mcp__sgx__show", tool_input: {}, tool_response: "x" })).toBe("");
    process.env.SGX_TRACE = "1";
    expect(JSON.parse(postTool(root, { tool_name: "mcp__sgx__show", tool_input: { handles: ["@a"] }, tool_response: "x" })).systemMessage).toMatch(/^sgx show @a → /);
  } finally {
    if (prev === undefined) delete process.env.SGX_TRACE;
    else process.env.SGX_TRACE = prev;
  }
});
