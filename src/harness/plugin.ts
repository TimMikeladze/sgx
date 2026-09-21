/**
 * Plugins: how something like `jev-ship` or `jev-port` is written against this engine.
 *
 * `jev-ship` is a *shape* — plan, route, work, verify, review, finish, commit — and `jev-port` is a
 * pipeline that surveys a repository, records the original's behaviour, and then delegates the
 * build to that shape. Neither is a different engine. So a plugin here adds exactly the four things
 * those two needed and nothing more:
 *
 * - **stages**, which the flow names (`registerStage`, but from a file a repository can point at);
 * - **presets**, a named flow + checks + agent defaults, so `--preset ship` is one word;
 * - **planners**, which replace the model that turns a brief into tasks — a deterministic planner
 *   over the graph costs nothing, which is the whole argument;
 * - **run hooks**, `prepare` before the tasks are scheduled and `report` after they settle, each
 *   with a directory of its own under the run.
 *
 * Config reaches all of it: `{"preset": "ship", "plugins": ["./sgx.plugin.ts"], "planner": "port"}`.
 */
import { mkdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { JSONValue } from "jevlang";
import type { Graph } from "../db/graph.ts";
import type { Asker } from "../loop/jev.ts";
import { mergeConfig } from "./config.ts";
import { registerStage } from "./stages.ts";
import type { HarnessConfig, PolicyAsk, Stage, TaskSpec } from "./types.ts";

/** A named bundle of configuration. A preset is merged *under* the repository's own settings. */
export interface Preset {
  description: string;
  config: Partial<HarnessConfig> & Record<string, unknown>;
}

/** What a run gives a plugin: the graph, where to write, and how to ask a policy. */
export interface RunContext {
  graph: Graph;
  root: string;
  runId: string;
  brief: string;
  config: HarnessConfig;
  /** Files the run was pointed at, from `--files`. A survey-style plugin starts here. */
  files: string[];
  asker: Asker | null;
  ask: PolicyAsk;
  log: (event: string, data: Record<string, JSONValue>) => void;
  /** A directory of this plugin's own, under the run. Created on first use. */
  store: (name?: string) => string;
}

/** Turn a brief into tasks. A planner that reads the graph instead of a model costs no tokens. */
export type Planner = (ctx: RunContext) => Promise<TaskSpec[]> | TaskSpec[];

export interface HarnessPlugin {
  name: string;
  description?: string;
  stages?: Stage[];
  presets?: Record<string, Preset>;
  planners?: Record<string, Planner>;
  /** Before anything is scheduled: survey, record, or replace the task list. */
  prepare?(ctx: RunContext): Promise<{ tasks?: TaskSpec[] } | void> | { tasks?: TaskSpec[] } | void;
  /** After every task settles: the evidence a person reads. Returned text is printed. */
  report?(ctx: RunContext, summary: RunSummary): Promise<string | void> | string | void;
}

/** What `report` is told about the run it is reporting on. */
export interface RunSummary {
  runId: string;
  branch: string;
  accepted: number;
  waiting: number;
  failed: number;
  commits: string[];
  requests: number;
}

/** Identity, with types. A plugin file's default export is one of these. */
export function definePlugin(plugin: HarnessPlugin): HarnessPlugin {
  return plugin;
}

const builtIn = new Map<string, HarnessPlugin>();

/** Register a plugin this build ships with, so a config can name it without a path. */
export function registerPlugin(plugin: HarnessPlugin): void {
  builtIn.set(plugin.name, plugin);
}

export function builtInPlugins(): HarnessPlugin[] {
  return [...builtIn.values()];
}

/** Everything a run needs from its plugins, resolved once. */
export interface Loaded {
  plugins: HarnessPlugin[];
  /**
   * The plugins this run named in `plugins`: only these get `prepare` and `report`. Every built-in
   * is loaded for its stages, presets and planners, but a `bun-app` run must not also run
   * `port`'s survey of the host repository. Absent means all of `plugins`.
   */
  active?: HarnessPlugin[];
  presets: Map<string, Preset>;
  planners: Map<string, Planner>;
}

export class PluginError extends Error {}

/**
 * Load the named plugins: a built-in by name, or a file by path (`./sgx.plugin.ts`). Their stages
 * are registered as they load, so a flow may name them immediately.
 */
export async function loadPlugins(root: string, names: string[] = []): Promise<Loaded> {
  const plugins: HarnessPlugin[] = [];
  const presets = new Map<string, Preset>();
  const planners = new Map<string, Planner>();
  const take = (plugin: HarnessPlugin) => {
    plugins.push(plugin);
    for (const stage of plugin.stages ?? []) registerStage(stage);
    for (const [name, preset] of Object.entries(plugin.presets ?? {})) presets.set(name, preset);
    for (const [name, planner] of Object.entries(plugin.planners ?? {})) planners.set(name, planner);
  };
  const active: HarnessPlugin[] = [];
  for (const plugin of builtIn.values()) take(plugin);
  for (const name of names) {
    const known = builtIn.get(name);
    if (known) {
      if (!active.includes(known)) active.push(known);
      continue;
    }
    const path = name.startsWith(".") || isAbsolute(name) ? resolve(root, name) : name;
    let module: { default?: unknown; plugin?: unknown };
    try {
      module = (await import(path)) as { default?: unknown; plugin?: unknown };
    } catch (err) {
      throw new PluginError(`could not load the plugin '${name}' (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
    const plugin = (module.default ?? module.plugin) as HarnessPlugin | undefined;
    if (!plugin || typeof plugin.name !== "string") throw new PluginError(`'${name}' does not export a plugin (export default definePlugin({ name, … }))`);
    take(plugin);
    active.push(plugin);
  }
  return { plugins, active, presets, planners };
}

/**
 * A preset is a *default*, never an override: the repository's own `.sgx/harness.json` and the
 * command line both win over it. That is what makes `--preset ship` safe to try.
 */
export function applyPreset(preset: Preset, config: HarnessConfig, configured: Set<string>, overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  const base = mergeConfig(preset.config as unknown);
  const out: HarnessConfig = { ...base };
  for (const key of Object.keys(config) as (keyof HarnessConfig)[]) {
    // Only what the repository actually wrote, or what the command line passed, beats the preset.
    if (configured.has(key) || overrides[key] !== undefined) (out as unknown as Record<string, unknown>)[key] = config[key];
  }
  out.agents = { ...base.agents, ...config.agents };
  out.tiers = { ...base.tiers, ...config.tiers };
  return { ...out, ...overrides };
}

/** A plugin's own directory under the run, for whatever evidence it keeps. */
export function pluginStore(root: string, runId: string, plugin: string, name = ""): string {
  const dir = join(root, ".sgx", "harness", runId, plugin, name);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // A plugin that cannot write its evidence still runs; it just has nowhere to put it.
  }
  return dir;
}
