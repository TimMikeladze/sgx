import { expect, test } from "bun:test";
import { COMMANDS, VERSION, helpText, main } from "./cli.ts";

const SPEC_COMMANDS = [
  "init", "index", "watch", "find", "outline", "show", "map", "flavors", "context", "impact",
  "tests", "check", "hotspots", "changes", "note", "stats", "mcp", "hook", "ui", "demo",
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
  expect(out[0]).toContain("usage: cairn");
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
  } finally {
    console.error = orig;
  }
});
