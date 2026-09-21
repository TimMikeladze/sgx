/**
 * `.sgx/harness.json`: the programmable part.
 *
 * The defaults are what an unconfigured repository gets, and they are the same six stages `sgx loop`
 * runs inside `fix()` — the difference is that here they are a list, so a repository can add a
 * `command` stage, drop `review`, or put its own registered stage between `work` and `verify`.
 *
 * Provider *discovery* is not configured here: that is jev's `.jev/providers.json`, and inventing a
 * second registry beside it was the one thing the design said not to do. `agents` and `tiers` say
 * which target a role asks for; jev decides what can serve it.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { targetOf } from "./target.ts";
import type { AgentTarget, CheckSpec, FlowStep, HarnessConfig, HumanMode, TaskKind } from "./types.ts";

/**
 * Where settings live, in the order they are merged.
 *
 * `.sgx/` is gitignored whole — `openGraph` writes a `.gitignore` of `*` into it — so a file there
 * is *this machine's*, never the team's. That is exactly the distinction wanted, once it is made on
 * purpose: `sgx.harness.json` at the repository root is the shared one, committed and reviewed;
 * `.sgx/harness.json` is the local one that overrides it without ever being pushed.
 */
export const GLOBAL_FILE = join(".sgx", "harness.json");
export const PROJECT_FILE = "sgx.harness.json";
export const LOCAL_FILE = join(".sgx", "harness.json");
/** The local file, kept under its old name for everything that already refers to it. */
export const CONFIG_FILE = LOCAL_FILE;
export const DEFAULT_ATTEMPTS = 3;
export const DEFAULT_PARALLEL = 2;
export const DEFAULT_CONTEXT_BUDGET = 3000;

/**
 * Stage order the defaults use: route before context before work, verify before finish.
 *
 * `hunt` sits between routing and the brief and costs nothing on a first attempt — there is no
 * failure to bisect yet. On a retry it turns the failing checks into ranked suspects, which is what
 * makes a retry here different from asking the same worker the same thing again.
 */
export const DEFAULT_FLOW: FlowStep[] = ["route", "hunt", "context", "work", "verify", "finish", "commit"];

/** What every repository is checked against without saying so: its tests, and contract drift. */
export const DEFAULT_CHECKS: CheckSpec[] = [
  { name: "tests", kind: "tests" },
  { name: "drift", kind: "drift" },
];

export const DEFAULT_TIERS: Record<string, AgentTarget> = {
  light: { effort: "low" },
  standard: { effort: "medium" },
  deep: { effort: "high" },
};

export const DEFAULTS: HarnessConfig = {
  human: "none",
  attempts: DEFAULT_ATTEMPTS,
  parallel: DEFAULT_PARALLEL,
  contextBudget: DEFAULT_CONTEXT_BUDGET,
  flow: DEFAULT_FLOW,
  checks: DEFAULT_CHECKS,
  agents: {},
  tiers: DEFAULT_TIERS,
};

const KINDS = new Set<TaskKind>(["code", "test", "docs", "setup", "feature"]);
const HUMAN = new Set<HumanMode>(["none", "gates", "all"]);

/** A malformed config is a setup error worth naming, never a silent default. */
export class ConfigError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readTarget(raw: unknown, where: string): AgentTarget {
  if (!isObject(raw)) throw new ConfigError(`${where} must be an object of provider, model, effort, budgetUsd`);
  const out: AgentTarget = {};
  for (const key of ["provider", "model", "effort"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    // `null` is "ask for nothing here", which is how a profile clears an effort a CLI cannot serve.
    if (value !== null && typeof value !== "string") throw new ConfigError(`${where}.${key} must be a string, or null to ask for none`);
    out[key] = value;
  }
  if (raw.budgetUsd !== undefined) {
    if (raw.budgetUsd !== null && (typeof raw.budgetUsd !== "number" || !Number.isFinite(raw.budgetUsd))) throw new ConfigError(`${where}.budgetUsd must be a number, or null for none`);
    out.budgetUsd = raw.budgetUsd as number | null;
  }
  if (raw.kinds !== undefined) {
    if (!isObject(raw.kinds)) throw new ConfigError(`${where}.kinds must be an object of task kinds`);
    out.kinds = Object.fromEntries(
      Object.entries(raw.kinds).map(([kind, target]) => {
        if (!KINDS.has(kind as TaskKind)) throw new ConfigError(`${where}.kinds.${kind} is not a task kind (${[...KINDS].join(", ")})`);
        return [kind, readTarget(target, `${where}.kinds.${kind}`)];
      }),
    );
  }
  return out;
}

function readCheck(raw: unknown, index: number): CheckSpec {
  if (!isObject(raw)) throw new ConfigError(`checks[${index}] must be an object`);
  const kind = raw.kind ?? "command";
  if (kind !== "command" && kind !== "tests" && kind !== "drift" && kind !== "shots") throw new ConfigError(`checks[${index}].kind must be command, tests, drift or shots`);
  if (kind === "command" && typeof raw.run !== "string") throw new ConfigError(`checks[${index}] is a command check and needs a 'run' line`);
  if (kind === "shots" && typeof raw.url !== "string") throw new ConfigError(`checks[${index}] is a shots check and needs a 'url'`);
  const name = typeof raw.name === "string" && raw.name ? raw.name : kind === "command" ? String(raw.run).split(/\s+/)[0]! : kind;
  const spec: CheckSpec = { name, kind };
  if (typeof raw.run === "string") spec.run = raw.run;
  if (typeof raw.url === "string") spec.url = raw.url;
  if (raw.timeout !== undefined) {
    if (typeof raw.timeout !== "number" || raw.timeout <= 0) throw new ConfigError(`checks[${index}].timeout must be a positive number of seconds`);
    spec.timeout = raw.timeout;
  }
  if (raw.kinds !== undefined) {
    if (!Array.isArray(raw.kinds) || raw.kinds.some((k) => typeof k !== "string" || !KINDS.has(k as TaskKind))) {
      throw new ConfigError(`checks[${index}].kinds must be task kinds: ${[...KINDS].join(", ")}`);
    }
    spec.kinds = raw.kinds as TaskKind[];
  }
  if (raw.optional !== undefined) {
    if (typeof raw.optional !== "boolean") throw new ConfigError(`checks[${index}].optional must be true or false`);
    spec.optional = raw.optional;
  }
  return spec;
}

function readFlow(raw: unknown): FlowStep[] {
  if (!Array.isArray(raw)) throw new ConfigError("flow must be a list of stage names or objects");
  return raw.map((entry, i) => {
    if (typeof entry === "string") return entry;
    if (!isObject(entry) || typeof entry.stage !== "string") throw new ConfigError(`flow[${i}] must be a stage name or an object with a 'stage'`);
    return entry as FlowStep;
  });
}

/** Merge a parsed object over the defaults. Unknown keys are ignored; bad ones are errors. */
export function mergeConfig(raw: unknown, base: HarnessConfig = DEFAULTS): HarnessConfig {
  if (raw === undefined || raw === null) return { ...base };
  if (!isObject(raw)) throw new ConfigError(`${CONFIG_FILE} must contain a JSON object`);
  const out: HarnessConfig = { ...base, agents: { ...base.agents }, tiers: { ...base.tiers } };
  if (raw.human !== undefined) {
    if (typeof raw.human !== "string" || !HUMAN.has(raw.human as HumanMode)) throw new ConfigError("human must be none, gates or all");
    out.human = raw.human as HumanMode;
  }
  for (const key of ["attempts", "parallel", "contextBudget"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new ConfigError(`${key} must be a whole number of at least 1`);
    out[key] = value;
  }
  if (raw.flow !== undefined) out.flow = readFlow(raw.flow);
  if (raw.flows !== undefined) {
    if (!isObject(raw.flows)) throw new ConfigError("flows must be an object of named flows");
    out.flows = Object.fromEntries(Object.entries(raw.flows).map(([name, steps]) => [name, readFlow(steps)]));
  }
  for (const key of ["preset", "planner", "profile"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new ConfigError(`${key} must be a string`);
    out[key] = value;
  }
  if (raw.profiles !== undefined) {
    if (!isObject(raw.profiles)) throw new ConfigError("profiles must be an object of named profiles");
    out.profiles = Object.fromEntries(
      Object.entries(raw.profiles).map(([name, value]) => {
        if (!isObject(value)) throw new ConfigError(`profiles.${name} must be an object of description, agents, tiers`);
        const targets = (key: "agents" | "tiers"): Record<string, AgentTarget> | undefined => {
          if (value[key] === undefined) return undefined;
          if (!isObject(value[key])) throw new ConfigError(`profiles.${name}.${key} must be an object`);
          return Object.fromEntries(Object.entries(value[key] as Record<string, unknown>).map(([k, t]) => [k, readTarget(t, `profiles.${name}.${key}.${k}`)]));
        };
        const agents = targets("agents");
        const tiers = targets("tiers");
        return [name, { ...(typeof value.description === "string" ? { description: value.description } : {}), ...(agents ? { agents } : {}), ...(tiers ? { tiers } : {}) }];
      }),
    );
  }
  if (raw.greenfield !== undefined) {
    if (typeof raw.greenfield !== "boolean") throw new ConfigError("greenfield must be true or false");
    out.greenfield = raw.greenfield;
  }
  if (raw.preview !== undefined) {
    const p = raw.preview;
    if (!isObject(p)) throw new ConfigError("preview must be an object of url, command, port, dir");
    const preview: NonNullable<HarnessConfig["preview"]> = {};
    for (const key of ["url", "command", "dir"] as const) {
      if (p[key] === undefined) continue;
      if (typeof p[key] !== "string") throw new ConfigError(`preview.${key} must be a string`);
      preview[key] = p[key] as string;
    }
    if (p.port !== undefined) {
      if (typeof p.port !== "number" || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535) throw new ConfigError("preview.port must be a port number");
      preview.port = p.port;
    }
    out.preview = preview;
  }
  if (raw.plugins !== undefined) {
    if (!Array.isArray(raw.plugins) || raw.plugins.some((p) => typeof p !== "string")) throw new ConfigError("plugins must be a list of names or paths");
    out.plugins = raw.plugins as string[];
  }
  if (raw.checks !== undefined) {
    if (!Array.isArray(raw.checks)) throw new ConfigError("checks must be a list");
    out.checks = raw.checks.map(readCheck);
  }
  if (raw.agents !== undefined) {
    if (!isObject(raw.agents)) throw new ConfigError("agents must be an object of role targets");
    // Per role, not per `agents` block: a project that names a model keeps the provider its
    // global settings chose, the same way a tier merges over a role.
    for (const [role, target] of Object.entries(raw.agents)) out.agents[role] = { ...out.agents[role], ...readTarget(target, `agents.${role}`) };
  }
  if (raw.tiers !== undefined) {
    if (!isObject(raw.tiers)) throw new ConfigError("tiers must be an object of tier targets");
    for (const [tier, target] of Object.entries(raw.tiers)) out.tiers[tier] = { ...out.tiers[tier], ...readTarget(target, `tiers.${tier}`) };
  }
  return out;
}

/** One settings file that exists, and what it is. */
export interface ConfigSource {
  scope: "global" | "project" | "local";
  path: string;
}

export interface LoadOptions {
  /** Where the global file lives. Tests point this elsewhere; it is `~` otherwise. */
  home?: string;
  /** Skip the global layer — `--no-global`, for a run that must depend on the repo alone. */
  global?: boolean;
}

/** The settings files that exist, in the order they are merged: global, project, local. */
export function configSources(root: string, opts: LoadOptions = {}): ConfigSource[] {
  const found: ConfigSource[] = [];
  if (opts.global !== false) {
    const global = join(opts.home ?? homedir(), GLOBAL_FILE);
    if (existsSync(global)) found.push({ scope: "global", path: global });
  }
  const project = join(root, PROJECT_FILE);
  if (existsSync(project)) found.push({ scope: "project", path: project });
  const local = join(root, LOCAL_FILE);
  if (existsSync(local)) found.push({ scope: "local", path: local });
  return found;
}

function readFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConfigError(`${path} is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
}

/**
 * The settings for this repository: the defaults, then every file that exists, then the caller's
 * overrides. Objects merge key by key (`agents`, `tiers`); a list — `flow`, `checks`, `plugins` —
 * is replaced whole by the nearer layer, because half a flow from one file and half from another
 * is a pipeline nobody wrote.
 */
export function loadConfig(root: string, overrides: Partial<HarnessConfig> = {}, opts: LoadOptions = {}): HarnessConfig {
  let config = DEFAULTS;
  for (const source of configSources(root, opts)) config = mergeConfig(readFile(source.path), config);
  return { ...config, ...overrides, agents: { ...config.agents, ...overrides.agents }, tiers: { ...config.tiers, ...overrides.tiers } };
}

/**
 * Which keys were actually set, across every layer — what tells a default from a choice, and so
 * what a preset may not overwrite.
 */
export function configuredKeys(root: string, opts: LoadOptions = {}): Set<string> {
  const keys = new Set<string>();
  for (const source of configSources(root, opts)) {
    const parsed = readFile(source.path);
    if (isObject(parsed)) for (const key of Object.keys(parsed)) keys.add(key);
  }
  return keys;
}

/**
 * The target a worker asks for. The precedence — role, tier, kind, environment, flags, per field —
 * lives in `target.ts`, because `sgx build agents` has to be able to explain it.
 */
export function workerTarget(config: HarnessConfig, tier: string, kind?: string): AgentTarget {
  return targetOf(config, { role: "worker", tier, ...(kind ? { kind } : {}) });
}

/** The checks that apply to one task: its own list if it named one, otherwise by kind. */
export function checksFor(config: HarnessConfig, task: { kind: TaskKind; checks?: string[] }): CheckSpec[] {
  const named = task.checks?.length ? new Set(task.checks) : null;
  return config.checks.filter((c) => (named ? named.has(c.name) : !c.kinds || c.kinds.includes(task.kind)));
}
