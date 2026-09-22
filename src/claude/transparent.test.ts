import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureWithHistory, GIT_ENV, type TempRepo } from "../../test/helpers/repo.ts";
import { main } from "../cli.ts";
import type { CodeIndex } from "./guard.ts";
import { opencodePlugin } from "./opencode.ts";
import { shimEnv, writeShims } from "./shims.ts";
import { breToJs, decideShell, planSearch, spanOfShellRead } from "./transparent.ts";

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

/** The fixture is small, so its searches only cross the threshold with it lowered (`hits`). */
async function hook(root: string, which: string, input: unknown, hits: string | null = "0"): Promise<string> {
  const proc = Bun.spawn([process.execPath, CLI, "hook", which, "--transparent"], {
    cwd: root,
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...GIT_ENV, CLAUDE_PROJECT_DIR: undefined, SGX_START_MAP_BUDGET: undefined, SGX_TRANSPARENT_SEARCH_HITS: hits ?? undefined },
  });
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return out;
}

const words = (line: string) => line.split(" ");

test("planSearch carries a grep's meaning over, or declines", () => {
  expect(planSearch(words("grep -rn runTask src"))).toEqual({ query: "runTask", paths: ["src"], caseSensitive: true, word: false, include: [] });
  expect(planSearch(words("grep -rni runtask src"))?.caseSensitive).toBe(false);
  expect(planSearch(words("rg -S runtask"))?.caseSensitive).toBeUndefined();
  expect(planSearch(["grep", "-rn", "foo\\|bar(", "src"])?.query).toBe("/foo|bar\\(/");
  expect(planSearch(["grep", "-rnE", "foo|bar\\(", "src"])?.query).toBe("/foo|bar\\(/");
  expect(planSearch(words("rg -n foo.bar -t ts src"))).toMatchObject({ query: "/foo.bar/", include: ["*.ts", "*.tsx", "*.mts", "*.cts"] });
  expect(planSearch(["grep", "-rn", "--include=*.ts", "-A", "3", "x", "src"])).toMatchObject({ query: "x", include: ["*.ts"] });
  expect(planSearch(words("git grep -n -w Read"))).toMatchObject({ query: "Read", word: true, paths: [] });
  // A literal that would read as /re/ is escaped into one.
  expect(planSearch(words("grep -rF /api/ src"))?.query).toBe("/\\/api\\//");
  // Output sgx does not reproduce, stdin, and syntax JavaScript lacks: left to grep.
  for (const line of ["grep -rl x src", "grep -rc x src", "grep -rv x src", "grep -ro x src", "grep x", "grep -rn -m 2 x src", "grep --exclude=*.md -rn x src"]) {
    expect(planSearch(words(line))).toBeNull();
  }
  expect(planSearch(["grep", "-rn", "[[:space:]]x", "src"])).toBeNull();
  expect(breToJs("a\\{2\\}b+")).toBe("a{2}b\\+");
});

test("spanOfShellRead reads sed, head and tail ranges", () => {
  expect(spanOfShellRead(["sed", "-n", "10,60p", "f.ts"])).toEqual({ span: 51, file: "f.ts" });
  expect(spanOfShellRead(["head", "-n", "300", "f.ts"])).toEqual({ span: 300, file: "f.ts" });
  expect(spanOfShellRead(["tail", "-40", "f.ts"])).toEqual({ span: 40, file: "f.ts" });
  expect(spanOfShellRead(["sed", "-i", "s/a/b/", "f.ts"])).toBeNull();
});

test("decideShell rewrites a lone search or a long cat, and lets everything else run", () => {
  const root = mkdtempSync(join(tmpdir(), "sgx-transparent-"));
  const index: CodeIndex = {
    file: (rel) => ({ "src/cli.ts": 900, "src/small.ts": 40 })[rel] ?? null,
    dir: (rel) => rel === "" || rel === "src" || rel.startsWith("src/"),
    doc: () => null,
    outline: () => [],
  };
  const cli = ["sgx"];
  // Every search here would match 100 lines, past the threshold, unless a test says otherwise.
  const d = (line: string, hits = 100) => decideShell(line, root, index, cli, root, () => hits);
  const search = d("grep -rn runTask src | head -50");
  expect(search.action).toBe("rewrite");
  expect(search.action === "rewrite" && search.command).toContain(`sgx search --root ${root} --case-sensitive --limit 50 runTask src`);
  // A small search runs raw: 12 hits, or a `head` that keeps it small.
  expect(d("grep -rn runTask src", 12).action).toBe("allow");
  expect(d("grep -rn runTask src | head -5").action).toBe("allow");
  // After a `cd`, paths are the repository's.
  const cd = d(`cd ${root}/src && grep -rn runTask .`);
  expect(cd.action === "rewrite" && cd.command).toMatch(/search --root \S+ --case-sensitive runTask src$/);
  expect(d("cat src/cli.ts").action).toBe("rewrite");
  expect(d("cat src/small.ts").action).toBe("allow");
  expect(d("sed -n 1,50p src/cli.ts").action).toBe("allow");
  expect(d("sed -n 1,600p src/cli.ts").action).toBe("rewrite");
  for (const line of ["grep -rl x src", "grep -rn x src | wc -l", "grep -rn x /etc", "grep -rn x node_modules", "bun test src", "ls src", "grep -rn x src/*.ts"]) {
    expect(d(line).action).toBe("allow");
  }
});

test("transparent hooks: a grep is rewritten and runs as sgx search, Grep is answered, reads up to 400 lines run", async () => {
  const r = await repo();
  await main(["index", "--root", r.root], () => {});
  const rewrite = JSON.parse(await hook(r.root, "pre-tool", { session_id: "t1", tool_name: "Bash", tool_input: { command: "grep -rn validate src", description: "find it" } }));
  const out = rewrite.hookSpecificOutput;
  expect(out.permissionDecision).toBe("allow");
  expect(out.updatedInput.description).toBe("find it");
  // The rewritten command is what the agent's shell runs: sgx's grouped output, after the note.
  const ran = Bun.spawnSync(["bash", "-c", out.updatedInput.command], { cwd: r.root, stdout: "pipe", env: { ...process.env, ...GIT_ENV } });
  const text = ran.stdout.toString();
  expect(text.split("\n")[0]).toStartWith("(answered by sgx search");
  expect(text).toMatch(/search "validate" · \d+ hits?/);

  // At the default threshold the same small search runs as written.
  expect(await hook(r.root, "pre-tool", { session_id: "t1", tool_name: "Bash", tool_input: { command: "grep -rn validate src" } }, null)).toBe("");
  const grep = JSON.parse(await hook(r.root, "pre-tool", { session_id: "t1", tool_name: "Grep", tool_input: { pattern: "validate", path: "src", output_mode: "content" } }));
  expect(grep.hookSpecificOutput.permissionDecision).toBe("deny");
  expect(grep.hookSpecificOutput.permissionDecisionReason).toMatch(/search "validate" · \d+ hits?/);
  expect(await hook(r.root, "pre-tool", { session_id: "t1", tool_name: "Grep", tool_input: { pattern: "validate", path: "src" } })).toBe("");
  expect(await hook(r.root, "pre-tool", { session_id: "t1", tool_name: "Read", tool_input: { file_path: join(r.root, "src/auth/login.ts") } })).toBe("");

  // Session start adds nothing: no routing lines, no map, no guidance.
  expect((await hook(r.root, "session-start", { session_id: "t2", source: "startup" })).trim()).toBe("");
});

test("init --claude --transparent writes hooks only, and switches existing sgx hooks in place", async () => {
  const r = await repo();
  expect(await main(["init", "--claude", "--transparent", "--root", r.root], () => {})).toBe(0);
  const settings = JSON.parse(await readFile(join(r.root, ".claude", "settings.json"), "utf8"));
  const commands = Object.values(settings.hooks as Record<string, { hooks: { command: string }[] }[]>).flat().flatMap((e) => e.hooks.map((h) => h.command));
  expect(commands.find((c) => c.includes("hook pre-tool"))).toEndWith("--transparent");
  expect(commands.find((c) => c.includes("hook session-start"))).toEndWith("--transparent");
  expect(commands.some((c) => c.includes("hook post-tool"))).toBe(false);
  expect(await Bun.file(join(r.root, ".mcp.json")).exists()).toBe(false);

  const classic = await repo();
  await main(["init", "--claude", "--auto", "--root", classic.root], () => {});
  const out: string[] = [];
  await main(["init", "--claude", "--transparent", "--root", classic.root], (t) => out.push(t));
  expect(out[0]).toContain("switched to transparent mode");
  const again = JSON.parse(await readFile(join(classic.root, ".claude", "settings.json"), "utf8"));
  expect(JSON.stringify(again)).toContain("hook pre-tool --transparent");
});

test("transparent fx shims answer a grep with sgx's output, and grep's exit codes", async () => {
  const r = await repo();
  await main(["index", "--root", r.root], () => {});
  writeShims(r.root, [process.execPath, CLI], { transparent: true });
  const sh = (line: string) => Bun.spawnSync(["bash", "-c", line], { cwd: r.root, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...GIT_ENV, ...shimEnv(r.root), SGX_TRANSPARENT_SEARCH_HITS: "0" } });
  const found = sh("grep -rn validate src");
  expect(found.exitCode).toBe(0);
  expect(found.stdout.toString()).toMatch(/^\(answered by sgx search/);
  const none = sh("grep -rn zzznotthere src");
  expect(none.exitCode).toBe(1);
  // Output sgx does not reproduce runs the real grep.
  const listed = sh("grep -rl validate src");
  expect(listed.exitCode).toBe(0);
  expect(listed.stdout.toString()).not.toContain("answered by");
});

test("sgx guard --transparent, as the opencode plugin calls it: a rewrite, and grep answered in the reason", async () => {
  const r = await repo();
  await main(["index", "--root", r.root], () => {});
  const ask = async (tool: string, input: unknown) => {
    const out: string[] = [];
    const proc = Bun.spawn([process.execPath, CLI, "guard", "--transparent", "--root", r.root], { stdin: new Blob([JSON.stringify({ tool, input, cwd: r.root })]), stdout: "pipe", env: { ...process.env, ...GIT_ENV, SGX_TRANSPARENT_SEARCH_HITS: "0" } });
    out.push(await new Response(proc.stdout).text());
    return JSON.parse(out[0]!);
  };
  expect((await ask("bash", { command: "grep -rn validate src" })).action).toBe("rewrite");
  // opencode's grep always returns lines, so it is answered like Claude's content mode.
  const grep = await ask("grep", { pattern: "validate", path: "src", include: "*.ts" });
  expect(grep.action).toBe("deny");
  expect(grep.reason).toMatch(/search "validate" · \d+ hits?/);
  // A Glob is answered the same way: the listing arrives as the denial's reason.
  const glob = await ask("glob", { pattern: "**/*.ts" });
  expect(glob.action).toBe("deny");
  expect(glob.reason).toContain("Glob was answered by sgx's file listing");
  expect(glob.reason).toMatch(/src\/[a-z]+\.ts · \d+ lines/);
  expect(opencodePlugin(undefined, { transparent: true })).toContain('"guard","--transparent"');
  expect(opencodePlugin(undefined, { transparent: true })).toContain("output.args.command = decision.command");
});

test("the opencode plugin blocks on a nudge, and names the bash tool's workdir as the guard's cwd", async () => {
  const r = await repo();
  await main(["index", "--root", r.root], () => {});
  // A glob over indexed code is the guard's one nudge — advice the plugin must not drop.
  const proc = Bun.spawn([process.execPath, CLI, "guard", "--root", r.root], {
    stdin: new Blob([JSON.stringify({ tool: "glob", input: { pattern: "**/*.ts" }, cwd: r.root })]),
    stdout: "pipe",
    env: { ...process.env, ...GIT_ENV },
  });
  const decision = JSON.parse(await new Response(proc.stdout).text());
  expect(decision.action).toBe("nudge");
  const plugin = opencodePlugin();
  expect(plugin).toContain('decision.action === "deny" || decision.action === "nudge"');
  expect(plugin).toContain("output.args.workdir");
});
