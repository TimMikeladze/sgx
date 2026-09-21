import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ArchRule {
  name: string;
  from: string;
  to: string;
}

/** `<root>/sgx.json` (docs/spec.md §3): file-set globs, test globs and architecture rules. */
export interface sgxConfig {
  include: string[];
  exclude: string[];
  tests: string[];
  rules: ArchRule[];
  /** `"auto"`: index and watch enrich pending symbols in the background (docs/spec.md §14). */
  enrich?: "auto";
}

export const DEFAULT_TESTS = [
  "**/*.{test,spec}.{ts,tsx,js,jsx}",
  "**/test_*.py",
  "**/*_test.py",
  "**/*_test.go",
  "**/*{Test,Tests}.java",
  "**/*{Test,Tests}.cs",
  "**/*Test.php",
  "**/*_test.rb",
  "**/*_spec.rb",
  "test/**",
  "tests/**",
  "__tests__/**",
];

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Read sgx.json; a missing or malformed file yields the defaults. */
export function loadConfig(root: string): sgxConfig {
  const cfg: sgxConfig = { include: [], exclude: [], tests: DEFAULT_TESTS, rules: [] };
  const file = join(root, "sgx.json");
  if (!existsSync(file)) return cfg;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return cfg;
  }
  if (typeof raw !== "object" || raw === null) return cfg;
  const o = raw as Record<string, unknown>;
  cfg.include = strings(o.include);
  cfg.exclude = strings(o.exclude);
  const tests = strings(o.tests);
  if (tests.length > 0) cfg.tests = tests;
  if (Array.isArray(o.rules)) {
    for (const r of o.rules) {
      const x = r as Record<string, unknown>;
      if (typeof x?.from === "string" && typeof x?.to === "string") {
        cfg.rules.push({ name: typeof x.name === "string" ? x.name : `${x.from} -> ${x.to}`, from: x.from, to: x.to });
      }
    }
  }
  if (o.enrich === "auto") cfg.enrich = "auto";
  return cfg;
}

/** Write the `enrich` setting to sgx.json, preserving every other key. `"off"` removes it. */
export function setEnrichMode(root: string, mode: "auto" | "off"): void {
  const file = join(root, "sgx.json");
  let raw: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed === "object" && parsed !== null) raw = parsed as Record<string, unknown>;
    } catch {
      // A malformed file is replaced, not merged: loadConfig already ignores it.
    }
  }
  if (mode === "auto") raw.enrich = "auto";
  else delete raw.enrich;
  mkdirSync(root, { recursive: true });
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
}

/** Compiled matchers for a config: `included(path)` for the file set, `isTest(path)`. */
export interface Matchers {
  included(path: string): boolean;
  isTest(path: string): boolean;
}

export function compileMatchers(cfg: sgxConfig): Matchers {
  const globs = (ps: string[]) => ps.map((p) => new Bun.Glob(p));
  const include = globs(cfg.include);
  const exclude = globs(cfg.exclude);
  const tests = globs(cfg.tests);
  const any = (gs: Bun.Glob[], path: string) => gs.some((g) => g.match(path));
  return {
    included: (path) => (include.length === 0 || any(include, path)) && !any(exclude, path),
    isTest: (path) => any(tests, path),
  };
}
