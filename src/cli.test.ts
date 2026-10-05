import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMANDS, VERSION, helpText, main, unknownCommandMessage } from "./cli.ts";

const SPEC_COMMANDS = [
  "init", "eject", "index", "watch", "find", "search", "outline", "show", "edit", "map", "mindmap", "flavors", "context", "impact",
  "tests", "check", "verify-edit", "docs", "source", "hotspots", "changes", "note", "stats", "enrich", "where", "narrate", "recall", "git", "github", "workspace",
  "project", "repo", "mcp", "usage", "improve", "hook", "guard", "shims", "trace", "ui", "demo",
];

test("command table matches spec section 11", () => {
  expect(Object.keys(COMMANDS)).toEqual(SPEC_COMMANDS);
  for (const c of SPEC_COMMANDS) expect(helpText()).toContain(c);
});

test("--version and --help", async () => {
  const out: string[] = [];
  expect(await main(["--version"], (t) => out.push(t))).toBe(0);
  expect(out).toEqual([VERSION]);
  out.length = 0;
  expect(await main(["--help"], (t) => out.push(t))).toBe(0);
  expect(out[0]).toContain("usage: sgx");
  out.length = 0;
  expect(await main(["--json", "--version"], (t) => out.push(t))).toBe(0);
  expect(JSON.parse(out[0]!)).toEqual({ version: VERSION });
});

test("bad flags and unknown commands fail", async () => {
  const errors: unknown[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    expect(await main(["ui", "--port", "abc"])).toBe(2);
    expect(String(errors[0])).toContain("--port needs a port number");
    errors.length = 0;
    expect(await main(["nope"])).toBe(2);
    expect(String(errors[0])).toContain("unknown command 'nope'");
    expect(unknownCommandMessage("serch")).toContain("did you mean `sgx search`?");
    expect(unknownCommandMessage("xyzzy")).not.toContain("did you mean");
    expect(unknownCommandMessage("loop")).toContain("no longer a command");
  } finally {
    console.error = orig;
  }
});

test("a command that defines --all keeps it; --all-repos always means the scope", async () => {
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  // An empty registry, not this machine's: the assertion below is about a workspace with nothing in it.
  const home = mkdtempSync(join(tmpdir(), "sgx-cli-home-"));
  const savedHome = process.env.SGX_HOME;
  process.env.SGX_HOME = home;
  try {
    // `check --all` has meant "every finding" since v0.1 and must not be read as a repository scope.
    const out: string[] = [];
    expect(await main(["check", "--all", "--no-refresh"], (t) => out.push(t))).toBeLessThan(2);
    expect(errors.join("\n")).not.toContain("workspace");

    // The unambiguous spelling still reaches the scope resolver, which reports an empty workspace.
    errors.length = 0;
    expect(await main(["check", "--all-repos", "--no-refresh"], () => {})).toBe(2);
    expect(errors.join("\n")).toMatch(/one repository at a time|no repositories/);
  } finally {
    console.error = orig;
    if (savedHome === undefined) delete process.env.SGX_HOME;
    else process.env.SGX_HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("scripts/sgx runs the working tree from any directory", async () => {
  const wrapper = join(import.meta.dir, "..", "scripts", "sgx");
  // Executable, and `bun link`-free: what `scripts/sgx --version` prints is this checkout's version.
  const version = Bun.spawnSync([wrapper, "--version"], { cwd: tmpdir() });
  expect(version.exitCode).toBe(0);
  expect(new TextDecoder().decode(version.stdout).trim()).toBe(VERSION);
  // Run from elsewhere, it answers about elsewhere: no root is baked into the wrapper.
  const help = Bun.spawnSync([wrapper, "--help"], { cwd: tmpdir() });
  expect(new TextDecoder().decode(help.stdout)).toContain("usage: sgx");
  expect(JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")).scripts.sgx).toBe("bun src/cli.ts");
});
