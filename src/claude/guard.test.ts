import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, guardMode, normalise, segments, stripHeredocs, type CodeIndex } from "./guard.ts";
import { answerGlob, decideShell } from "./transparent.ts";
import { parseTraceLine, postTool, traceLine } from "./trace.ts";

const root = mkdtempSync(join(tmpdir(), "sgx-guard-"));
/** `src/` holds indexed code; `README.md` is a long indexed document and `docs/short.md` a short one. */
const index: CodeIndex = {
  file: (rel) => ({ "src/cli.ts": 900, "src/small.ts": 40 })[rel] ?? null,
  dir: (rel) => rel === "" || rel === "src" || rel.startsWith("src/"),
  doc: (rel) => ({ "README.md": 2100, "docs/short.md": 80 })[rel] ?? null,
  outline: (rel) => (rel === "src/cli.ts" ? ["@abcde fn main  L199-400"] : ["@fghij section Install  L10-60"]),
  list: (rel, opts = {}) => {
    const prefix = rel === "" ? "" : `${rel}/`;
    const globs = (opts.include ?? []).map((g) => new Bun.Glob(g));
    return [
      { path: "src/cli.ts", loc: 900 },
      { path: "src/small.ts", loc: 40 },
      { path: "src/lang/reader.rkt", loc: 120 },
    ]
      .filter((f) => f.path.startsWith(prefix))
      .filter((f) => (globs.length ? globs.some((g) => g.match(f.path.slice(prefix.length))) : true))
      .filter((f) => (opts.depth === undefined ? true : f.path.slice(prefix.length).split("/").length <= opts.depth));
  },
};
const shell = (command: string) => decide({ kind: "shell", command }, root, index).action;

test("a search or read over indexed code is redirected; work and unindexed paths are not", () => {
  expect(shell("grep -rn runTask src")).toBe("deny");
  expect(shell("rg runTask")).toBe("deny"); // no path: where the shell stands, the repository
  expect(shell("sed -n '1,40p' src/cli.ts")).toBe("deny");
  expect(shell("ls src && cat src/cli.ts | head -20")).toBe("deny");
  expect(shell(`cd ${root} && find src -name '*.ts'`)).toBe("deny");

  // Work beside a search does not make the search work; work alone is left alone.
  expect(shell("grep -n runTask src/cli.ts; git log --oneline -3")).toBe("deny");
  expect(shell("sed -n 1,40p src/cli.ts && bun test src")).toBe("deny");
  expect(decide({ kind: "shell", command: "cat src/cli.ts; python3 x.py" }, root, index).reason).toContain("Run the rest of the line without it.");
  expect(shell("bun test src && git status")).toBe("allow");
  // An environment prefix is not the verb; a heredoc body is not a command.
  expect(shell("LC_ALL=C grep -rn runTask src")).toBe("deny");
  expect(shell("python3 - <<'EOF'\ngrep -rn runTask src\ncat src/cli.ts\nEOF\ngit status")).toBe("allow");
  expect(shell("cat > src/new.ts <<EOF\nls src\nEOF")).toBe("allow");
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

test("a denied ls or find, and a nudged Glob, carry the listing in the same turn", () => {
  const ls = decide({ kind: "shell", command: "ls src" }, root, index);
  expect(ls.action).toBe("deny");
  expect(ls.reason).toContain("sgx answered this listing from the graph · 3 entries under src:");
  expect(ls.reason).toContain("src/cli.ts · 900 lines");
  expect(ls.reason).toContain("src/lang/"); // a deeper file's directory still shows
  expect(ls.reason).not.toContain("reader.rkt"); // ls reads one level

  const found = decide({ kind: "shell", command: "find src" }, root, index);
  expect(found.action).toBe("deny");
  expect(found.reason).toContain("3 entries under src:");
  expect(found.reason).toContain("src/lang/reader.rkt · 120 lines"); // find walks recursively

  const glob = decide({ kind: "glob", path: "src", pattern: "**/*.ts" }, root, index);
  expect(glob.action).toBe("nudge");
  expect(glob.reason).toContain("matching '**/*.ts'");
  expect(glob.reason).toContain("src/cli.ts · 900 lines");
  expect(glob.reason).not.toContain("reader.rkt"); // the glob asked for *.ts

  const bare = decide({ kind: "glob", path: "src" }, root, index); // opencode's ls tool
  expect(bare.action).toBe("nudge");
  expect(bare.reason).toContain("3 entries under src:");

  // Every path a multi-path ls names is answered, not just the first.
  const two = decide({ kind: "shell", command: "ls src src/lang" }, root, index);
  expect(two.reason).toContain("3 entries under src:");
  expect(two.reason).toContain("under src/lang:");

  // A negated pattern excludes; the rest of the listing still answers.
  const negated = decide({ kind: "glob", path: "src", pattern: "!**/small.ts" }, root, index);
  expect(negated.reason).toContain("src/cli.ts · 900 lines");
  expect(negated.reason).toContain("src/lang/reader.rkt · 120 lines");
  expect(negated.reason).not.toContain("src/small.ts ·");
});

test("transparent mode answers a Glob in its denial, like Grep's content mode", () => {
  const answered = answerGlob({ path: "src", pattern: "**/*.ts" }, root, index);
  expect(answered.action).toBe("deny");
  expect(answered.reason).toContain("Glob was answered by sgx's file listing");
  expect(answered.reason).toContain("src/cli.ts · 900 lines");
  expect(answered.reason).not.toContain("reader.rkt");
  // One level deep without a pattern, like ls; unindexed paths run as written.
  expect(answerGlob({ path: "src" }, root, index).reason).toContain("3 entries under src:");
  expect(answerGlob({ path: "/tmp" }, root, index).action).toBe("allow");

  // A sibling repository's path is answered from that repository's graph, as an absolute listing.
  const sibIndex: CodeIndex = {
    file: () => null,
    dir: (rel) => rel === "" || rel === "src",
    list: () => [{ path: "src/other/x.ts", loc: 10 }],
  };
  const siblings = () => ({ root: "/sib", index: sibIndex });
  const sib = answerGlob({ path: "/sib/src" }, root, index, root, siblings);
  expect(sib.action).toBe("deny");
  expect(sib.reason).toContain("under /sib/src:");
  expect(sib.reason).toContain("/sib/src/other/"); // one level, like ls; the prefix is not doubled
});

test("transparent mode answers a shell ls or find in its denial, as the classic guard denies it", () => {
  const ls = decideShell("ls src", root, index, ["sgx"], root);
  expect(ls.action).toBe("deny");
  expect(ls.reason).toContain("ls was answered by sgx's file listing");
  expect(ls.reason).toContain("src/cli.ts · 900 lines");
  expect(ls.reason).toContain("src/lang/");
  expect(ls.reason).not.toContain("reader.rkt"); // one level

  // find stays deep, and its -name filters the walk.
  const found = decideShell("find src -name '*.rkt'", root, index, ["sgx"], root);
  expect(found.action).toBe("deny");
  expect(found.reason).toContain("find was answered");
  expect(found.reason).toContain("src/lang/reader.rkt · 120 lines");
  expect(found.reason).not.toContain("src/cli.ts");

  // What sgx does not index runs as written.
  expect(decideShell("ls /tmp", root, index, ["sgx"], root).action).toBe("allow");
});

test("a long Markdown document is read by section and searched with search; short, piped and written ones pass", () => {
  expect(shell("cat README.md")).toBe("deny");
  expect(shell("sed -n '100,180p' README.md")).toBe("deny");
  expect(shell("head -50 README.md && git status")).toBe("deny");
  expect(decide({ kind: "shell", command: "cat README.md" }, root, index).reason).toContain("outline README.md, then show");
  const search = decide({ kind: "shell", command: "grep -n hook README.md" }, root, index).reason!;
  expect(search).toContain("search hook README.md");
  expect(decide(normalise("Grep", { pattern: "hook", path: "README.md" }), root, index).action).toBe("deny");

  expect(shell("cat docs/short.md")).toBe("allow");
  expect(shell("cat README.md | grep -c hook")).toBe("allow"); // feeds a pipe
  expect(shell("git show HEAD:README.md | head -20")).toBe("allow");
  expect(shell("sed -i 's/a/b/' README.md")).toBe("allow");
  expect(shell("head -5 README.md > top.md")).toBe("allow");
  expect(shell("ls docs")).toBe("allow"); // listing a docs directory is not a read of one
});

test("searching or listing indexed config is redirected; reading a short config file is not", () => {
  const withConfig: CodeIndex = {
    ...index,
    indexed: (rel) => rel === ".github/workflows/ci.yml" || rel === "package.json",
    indexedDir: (rel) => rel === ".github" || rel === ".github/workflows",
  };
  const on = (command: string) => decide({ kind: "shell", command }, root, withConfig).action;
  expect(on("ls .github/workflows")).toBe("deny");
  expect(on("ls .github/workflows && grep -n macos .github/workflows/*")).toBe("deny");
  expect(on("grep -n runs-on .github/workflows/ci.yml")).toBe("deny");
  expect(decide(normalise("Grep", { pattern: "runs-on", path: ".github" }), root, withConfig).action).toBe("deny");
  expect(decide({ kind: "shell", command: "grep -n runs-on .github/workflows/ci.yml" }, root, withConfig).reason).toContain("search runs-on");
  // A read of a config file is cheap and often needed verbatim; without config indexed nothing changes.
  expect(on("cat .github/workflows/ci.yml")).toBe("allow");
  expect(on("cat package.json | head -5")).toBe("allow");
  expect(shell("grep -n runs-on .github/workflows/ci.yml")).toBe("allow");
});

test("find -exec is judged by the command it runs", () => {
  expect(shell("find src -name '*.ts' -exec grep -l runTask {} \\;")).toBe("deny");
  expect(decide({ kind: "shell", command: "find src -name '*.ts' -exec grep -l runTask {} +" }, root, index).reason).toContain("search runTask");
  expect(shell("find src -name '*.ts' -exec cat {} \\;")).toBe("deny");
  expect(shell("find src -name '*.orig' -exec rm {} \\;")).toBe("allow");
  expect(shell("find src -name '*.ts' -exec sed -i 's/a/b/' {} +")).toBe("allow");
  expect(shell("find src -name '*.tmp' -delete")).toBe("allow");
  expect(shell("find /tmp -name '*.ts' -exec grep -l x {} +")).toBe("allow");
});

test("the deny names the sgx equivalent and a CLI form that always gets through", () => {
  const d = decide({ kind: "shell", command: "grep -rn runTask src" }, root, index, "sgx");
  expect(d.reason).toContain("search runTask");
  expect(d.reason).toContain("`sgx search runTask`");
  expect(shell("sgx search runTask")).toBe("allow");
});

test("each client's tool names normalise to the same call", () => {
  expect(normalise("Bash", { command: "rg x" })).toEqual({ kind: "shell", command: "rg x" });
  expect(normalise("shell", { command: ["bash", "-lc", "rg x"] })).toEqual({ kind: "shell", command: "rg x" });
  expect(normalise("grep", { pattern: "x", path: "src" })).toEqual({ kind: "search", path: "src", pattern: "x" });
  expect(normalise("read", { filePath: "src/cli.ts" })).toEqual({ kind: "read", path: "src/cli.ts", ranged: false });

  // A whole long file is denied with its outline; a ranged read (enough before an Edit) and a short file pass.
  const whole = decide(normalise("Read", { file_path: "src/cli.ts" }), root, index);
  expect(whole.action).toBe("deny");
  expect(whole.reason).toContain("ranged Read");
  expect(whole.reason).toContain("@abcde fn main  L199-400");
  expect(decide(normalise("Read", { file_path: "README.md" }), root, index).reason).toContain("@fghij section Install  L10-60");
  expect(decide(normalise("Read", { file_path: "src/cli.ts", offset: 10, limit: 20 }), root, index).action).toBe("allow");
  expect(decide(normalise("Read", { file_path: "src/small.ts" }), root, index).action).toBe("allow");
  expect(decide(normalise("Read", { file_path: "docs/short.md" }), root, index).action).toBe("allow");

  // A range wider than RANGE_LINES, or with no end, is a whole-file read in two arguments.
  expect(decide(normalise("Read", { file_path: "src/cli.ts", offset: 1, limit: 250 }), root, index).action).toBe("allow");
  const wide = decide(normalise("Read", { file_path: "src/cli.ts", offset: 1, limit: 800 }), root, index);
  expect(wide.action).toBe("deny");
  expect(wide.reason).toContain("over 250");
  expect(decide(normalise("Read", { file_path: "src/cli.ts", offset: 100 }), root, index).action).toBe("deny");
  expect(decide(normalise("Read", { file_path: "src/cli.ts", view_range: [10, 40] }), root, index).action).toBe("allow");
  expect(decide(normalise("Read", { file_path: "src/cli.ts", view_range: [1, -1] }), root, index).action).toBe("deny");
  expect(decide(normalise("Read", { file_path: "src/small.ts", limit: 5000 }), root, index).action).toBe("allow");
  expect(decide(normalise("Grep", { pattern: "x", path: "src" }), root, index).action).toBe("deny");
});

test("ranged reads of one long file add up across a session; short files are never counted", () => {
  const counted = new Map<string, number>();
  const reads = { seen: (f: string) => counted.get(f) ?? 0, add: (f: string, n: number) => void counted.set(f, (counted.get(f) ?? 0) + n) };
  const read = (file_path: string, offset: number, limit: number) => decide(normalise("Read", { file_path, offset, limit }), root, index, "sgx", root, undefined, reads);
  expect(read("src/cli.ts", 1, 250).action).toBe("allow");
  expect(read("src/cli.ts", 251, 150).action).toBe("allow"); // 400: at the cap
  const chunk = read("src/cli.ts", 401, 50);
  expect(chunk.action).toBe("deny");
  expect(chunk.reason).toContain("read 400 lines of src/cli.ts");
  expect(chunk.reason).toContain("@abcde fn main");
  expect(counted.get("src/cli.ts")).toBe(400); // a denied read is not counted
  for (let i = 0; i < 20; i++) expect(read("src/small.ts", 1, 40).action).toBe("allow");
  expect(counted.has("src/small.ts")).toBe(false);
});

test("the mode comes from the flag, then the environment; SGX_DISABLE wins", () => {
  expect(guardMode(undefined, {})).toBe("deny");
  expect(guardMode(undefined, { SGX_GUARD: "nudge" })).toBe("nudge");
  expect(guardMode("off", { SGX_GUARD: "nudge" })).toBe("off");
  expect(guardMode("deny", { SGX_DISABLE: "1" })).toBe("off");
  expect(segments(`grep "a b" 'c;d' && ls`).map((w) => [...w])).toEqual([["grep", "a b", "c;d"], ["ls"]]);
  expect(segments("ls | grep x || true").map((w) => w.piped ?? false)).toEqual([false, true, false]);
  expect(stripHeredocs("cat <<-'X' > f\n\tgrep a\n\tX\nls")).toBe("cat <<-'X' > f\nls");
});

test("the trace names sgx's calls and nothing else, and only when it is on", () => {
  const line = traceLine("mcp__sgx__outline", { paths: ["src/claude"] }, [{ type: "text", text: "src/claude/ · 7 files · outline ~1.1k tok\n@a fn x" }]);
  expect(line).toMatch(/^sgx outline src\/claude → src\/claude\/ · 7 files · outline ~1\.1k tok · ~\d+ tok$/);
  expect(traceLine("Bash", { command: "ls" }, "x")).toBeNull();
  // `sgx trace tail --json` reads the log lines back into their parts.
  expect(parseTraceLine(`2026-01-01T00:00:00.000Z ${line}`)).toMatchObject({ tool: "outline", args: "src/claude", summary: "src/claude/ · 7 files · outline ~1.1k tok" });
  expect(parseTraceLine("2026-01-01T00:00:00.000Z sgx map → ~12 tok")).toEqual({ at: "2026-01-01T00:00:00.000Z", tool: "map", args: "", summary: "", tokens: "12" });
  expect(parseTraceLine("garbage")).toBeNull();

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

test("a path in a registered sibling repository is judged against that repository's index", () => {
  const sibRoot = mkdtempSync(join(tmpdir(), "sgx-sibling-"));
  const sibIndex: CodeIndex = { file: (rel) => (rel === "src/lang.ts" ? 700 : null), dir: (rel) => rel === "" || rel === "src" };
  const siblings = (abs: string) => (abs.startsWith(sibRoot) ? { root: sibRoot, index: sibIndex } : null);
  const d = decide({ kind: "shell", command: `grep -rn parse ${sibRoot}/src` }, root, index, "sgx", root, siblings);
  expect(d.action).toBe("deny");
  expect(d.reason).toContain(`search parse ${sibRoot}/src`);
  expect(decide({ kind: "shell", command: `cat ${sibRoot}/src/lang.ts` }, root, index, "sgx", root, siblings).action).toBe("deny");
  expect(decide(normalise("Read", { file_path: `${sibRoot}/src/lang.ts` }), root, index, "sgx", root, siblings).reason).toContain(`${sibRoot}/src/lang.ts is 700 lines`);
  // Unregistered paths outside the repository stay the shell's.
  expect(decide({ kind: "shell", command: "grep -rn parse /opt/other/src" }, root, index, "sgx", root, siblings).action).toBe("allow");
});

test("a linked worktree maps back to its repository; the repository itself does not", async () => {
  const { worktreeRoot } = await import("./guard.ts");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const repo = mkdtempSync(join(tmpdir(), "sgx-wt-"));
  mkdirSync(join(repo, ".git", "worktrees", "t1"), { recursive: true });
  const wt = mkdtempSync(join(tmpdir(), "sgx-wt-work-"));
  mkdirSync(join(wt, "src"));
  writeFileSync(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "t1")}\n`);
  expect(worktreeRoot(join(wt, "src"), repo)).toBe(realpathSync(wt));
  expect(worktreeRoot(repo, repo)).toBeNull();
});

test("a grep with no path and no -r reads stdin, not the repository", () => {
  expect(shell("grep -Ee '^(prefix|globalconfig) *=' < ~/.npmrc")).toBe("allow");
  expect(shell("grep -rn runTask")).toBe("deny"); // recursive: where the shell stands
  expect(shell("rg runTask")).toBe("deny");
});
