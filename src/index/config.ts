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
  /**
   * `"auto"` (the default): a `where` question the lexical matcher answers weakly or not at all is
   * routed through jev once and cached. `"off"`: only an explicit `--route` reaches the model.
   */
  route: "auto" | "off";
  /** The second model (src/semantic/narrator.ts). Off unless asked for: it costs money per pass. */
  narrator: NarratorConfig;
  /**
   * How `sgx init --claude` wires Claude Code when no mode flag is given: `push` (the default —
   * the graph's answers unasked, nothing refused), `auto` (push plus the guard), `transparent`,
   * `classic`. Written by the flag that last chose a mode, so a repository keeps its choice
   * (docs/transparent.md has the measured cost of each).
   */
  wiring?: "auto" | "classic" | "push" | "transparent";
  /**
   * Concepts a person accepted from `sgx enrich --propose` (name → criteria). The vocabulary treats
   * them like the concepts it derives from directories, and they win over a directory concept's
   * generic criteria when the names meet.
   */
  concepts: Record<string, string>;
  /** The companion map (docs/companion.md §16). */
  map: MapConfig;
}

export interface MapConfig {
  /** Write `.sgx/map.json` on every change so the map is committed with the code (default true). */
  commit: boolean;
  /** Where decided decisions are written as ADRs (default `docs/decisions`, or an existing `docs/adr`/`adr`). */
  decisionsDir: string;
  /** Minutes after which an unanswered ask-first edit is allowed; 0 waits forever (default). */
  askFirstTimeoutMinutes: number;
}

/**
 * `summaries`: `"off"` never generates; `"ask"` generates on `sgx narrate`; `"auto"` also generates
 * after each auto-enrichment pass. Serving is separate: a pack carries them only under
 * `sgx context --summaries`. `provider` picks the
 * transport: the Anthropic API (the default, `$ANTHROPIC_API_KEY`) or the local `claude` CLI.
 */
export interface NarratorConfig {
  summaries: "off" | "ask" | "auto";
  provider: "anthropic" | "claude-cli";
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
/** An existing ADR folder wins over the default, so decisions land beside the ones already written. */
function defaultMapConfig(root: string): MapConfig {
  const decisionsDir = ["docs/adr", "adr", "docs/decisions"].find((d) => existsSync(join(root, d))) ?? "docs/decisions";
  return { commit: true, decisionsDir, askFirstTimeoutMinutes: 0 };
}

export function loadConfig(root: string): sgxConfig {
  const cfg: sgxConfig = { include: [], exclude: [], tests: DEFAULT_TESTS, rules: [], route: "auto", narrator: { summaries: "off", provider: "anthropic" }, concepts: {}, map: defaultMapConfig(root) };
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
  if (typeof o.map === "object" && o.map !== null) {
    const m = o.map as Record<string, unknown>;
    if (m.commit === false) cfg.map.commit = false;
    if (typeof m.decisionsDir === "string" && m.decisionsDir.trim()) cfg.map.decisionsDir = m.decisionsDir.trim().replace(/\/+$/, "");
    if (typeof m.askFirstTimeoutMinutes === "number" && m.askFirstTimeoutMinutes >= 0) cfg.map.askFirstTimeoutMinutes = m.askFirstTimeoutMinutes;
  }
  if (o.enrich === "auto") cfg.enrich = "auto";
  if (o.route === "off") cfg.route = "off";
  if (o.wiring === "auto" || o.wiring === "classic" || o.wiring === "push" || o.wiring === "transparent") cfg.wiring = o.wiring;
  if (typeof o.narrator === "object" && o.narrator !== null) {
    const n = o.narrator as Record<string, unknown>;
    if (n.summaries === "ask" || n.summaries === "auto") cfg.narrator.summaries = n.summaries;
    if (n.provider === "claude-cli") cfg.narrator.provider = "claude-cli";
  }
  if (typeof o.concepts === "object" && o.concepts !== null && !Array.isArray(o.concepts)) {
    for (const [name, detail] of Object.entries(o.concepts as Record<string, unknown>)) if (typeof detail === "string" && detail) cfg.concepts[name] = detail;
  }
  return cfg;
}

/** Read, change and write sgx.json, keeping every key `mutate` does not touch. A malformed file is replaced. */
export function updateConfigFile(root: string, mutate: (raw: Record<string, unknown>) => void): void {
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
  mutate(raw);
  mkdirSync(root, { recursive: true });
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
}

/** Remember the wiring mode `sgx init` chose, so the next `sgx init --claude` with no flag repeats it. */
export function setWiring(root: string, mode: "auto" | "classic" | "push" | "transparent"): void {
  updateConfigFile(root, (raw) => {
    if (mode === "push") delete raw.wiring;
    else raw.wiring = mode;
  });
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
