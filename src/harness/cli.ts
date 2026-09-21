/**
 * `sgx build`: the harness, from the command line.
 *
 * `sgx loop` is one defect; this is a brief. The same engine runs both — the difference is what is
 * put into it (a task graph rather than one symptom) and what comes out (a branch of commits
 * rather than one).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Command } from "../cli.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { JevUnavailable } from "../loop/jev.ts";
import { withSpinner } from "../render/term.ts";
import { CONFIG_FILE, ConfigError, DEFAULTS, GLOBAL_FILE, LOCAL_FILE, PROJECT_FILE, configSources, configuredKeys, loadConfig } from "./config.ts";
import { PluginError, applyPreset, loadPlugins, type Loaded } from "./plugin.ts";
import { PlanError } from "./plan.ts";
import { appendInbox, readInbox } from "./owner.ts";
import { renderAgents, renderBriefs, renderInbox, renderPlan, renderProfiles, renderRun, renderRuns } from "./render.ts";
import { applyProfile, findProfile, profilesOf } from "./profiles.ts";
import { PROFILE_ENV, resolveAll } from "./target.ts";
import { listRuns, runBuild, type RunOptions } from "./run.ts";
import { stageNames } from "./stages.ts";
import type { HarnessConfig, HumanMode, TaskKind, TaskSpec } from "./types.ts";

const USAGE = [
  "usage: sgx build <brief> [--preset <name>] [--tasks <file|->] [--files <glob>…] [--plan]",
  "                 [--dry-run] [--parallel n] [--attempts n] [--human none|gates|all]",
  "                 [--profile <name>] [--provider p] [--model m] [--budget usd] [--no-judge]",
  "                 [--resume <run>] [--json]",
  "       sgx build agents [--preset <name>] [--profile <name>] [--provider p] [--model m]",
  "       sgx build presets",
  "       sgx build profiles",
  "       sgx build runs",
  "       sgx build inbox [<run>]",
  "       sgx build answer <question-id> <answer> [--run <run>]",
  "       sgx build init [--global|--local]",
  "",
  "  <brief>        what to build, in the words you would use with a person",
  "  --preset       a named flow + checks + agents to start from (sgx build presets)",
  "  --profile      who does the work: a named cast of providers (sgx build profiles)",
  "  --tasks        skip the planner: one task per line, `<ref> :: <what to do>` or JSON",
  "  --files        the scope a planner works from, repeatable (`src/parse/**`)",
  "  --plan         plan and schedule only; call no worker",
  "  --dry-run      go as far as the brief for every task; call no worker",
  "  --human        who answers a question: none (the default), gates, all",
  "  --resume       continue a run by its id, with accepted tasks skipped",
  "",
  "  agents         which provider, model and effort each role and tier would use, and why",
  "  presets        the presets and plugins this build knows, and what each is for",
  "  profiles       the provider casts this build knows: claude, codex, fx, opencode, glm, mixes",
  "  runs           the runs this repository has on disk",
  "  inbox          the questions a run raised, and how each was settled",
  "  answer         answer an open question so its task can run again",
  `  init           write settings to edit: ${PROJECT_FILE} by default (committed),`,
  `                 --local for ${LOCAL_FILE} (this machine), --global for ~/${GLOBAL_FILE}`,
  "",
  "  settings merge global → project → local → environment → flags; lists are replaced,",
  "  objects merge key by key. --no-global leaves the global file out of a run.",
  "",
  "Each accepted task is one commit on the run's branch. Nothing is merged for you.",
].join("\n");

/** The task kinds the agents table shows a row for when a tier names one. */
const KINDS = ["code", "test", "docs", "setup", "feature"] as const;

type Ctx = Parameters<NonNullable<Command["run"]>>[0];
type Flags = ReturnType<typeof parseFlags>;

/** `<ref> :: <what to do>` per line, or a JSON array of task objects. */
export function parseTaskFile(text: string): TaskSpec[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : (parsed as { tasks?: unknown }).tasks;
    if (!Array.isArray(list)) throw new Error("a JSON task file must be a list of tasks, or an object with a 'tasks' list");
    return list.map((raw, i) => {
      const t = raw as Partial<TaskSpec>;
      if (!t.brief) throw new Error(`tasks[${i}] has no brief`);
      return {
        id: t.id ?? `t${i + 1}`,
        title: t.title ?? t.brief.slice(0, 60),
        kind: (t.kind ?? "code") as TaskKind,
        brief: t.brief,
        ...(t.target ? { target: t.target } : {}),
        ...(t.files ? { files: t.files } : {}),
        ...(t.deps ? { deps: t.deps } : {}),
        ...(t.checks ? { checks: t.checks } : {}),
        ...(t.acceptance ? { acceptance: t.acceptance } : {}),
      };
    });
  }
  const out: TaskSpec[] = [];
  for (const raw of trimmed.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const split = line.indexOf("::");
    const target = split > 0 ? line.slice(0, split).trim() : "";
    const brief = split > 0 ? line.slice(split + 2).trim() : line;
    out.push({ id: `t${out.length + 1}`, title: brief.slice(0, 60), kind: "code", brief, ...(target ? { target } : {}) });
  }
  return out;
}

export const buildCommand: Command = {
  summary: "a brief to a branch of verified commits: plan, schedule, work, check, decide",
  owner: "T22",
  async run(ctx) {
    const flags = parseFlags(ctx.args, ["--tasks", "--parallel", "--attempts", "--human", "--provider", "--model", "--budget", "--resume", "--run", "--preset", "--profile", "--files"]);
    const sub = flags.positional[0];
    if (flags.bools.has("--help")) {
      ctx.out(USAGE);
      return 0;
    }
    if (sub === "presets") return presets(ctx);
    if (sub === "profiles") return profiles(ctx, flags);
    if (sub === "agents") return agents(ctx, flags);
    if (sub === "runs") return listing(ctx);
    if (sub === "inbox") return inbox(ctx, flags);
    if (sub === "answer") return answer(ctx, flags);
    if (sub === "init") return init(ctx, flags);

    const brief = flags.positional.join(" ").trim();
    const resume = flags.values.get("--resume");
    const taskFile = flags.values.get("--tasks");
    if (!brief && !resume && !taskFile) {
      ctx.out(USAGE);
      return 2;
    }

    let config: HarnessConfig;
    let plugins: Loaded;
    try {
      const overrides = overridesOf(flags);
      config = loadConfig(ctx.root, overrides, layerOpts(flags));
      plugins = await loadPlugins(ctx.root, config.plugins ?? []);
      // A preset is a default: the repository's own settings and the command line both beat it.
      const wanted = flags.values.get("--preset") ?? config.preset;
      if (wanted) {
        const preset = plugins.presets.get(wanted);
        if (!preset) {
          console.error(`sgx build: no preset called '${wanted}' (have ${[...plugins.presets.keys()].join(", ")})`);
          return 2;
        }
        config = applyPreset(preset, config, configuredKeys(ctx.root, layerOpts(flags)), overrides);
        // A preset may bring plugins of its own — the port preset brings the port planner.
        if (config.plugins?.length) plugins = await loadPlugins(ctx.root, config.plugins);
      }
      // The cast, after the flow: a preset may name a profile, and `--profile` beats both.
      const applied = withProfile(config, ctx.root, flags);
      if (typeof applied === "string") {
        console.error(applied);
        return 2;
      }
      config = applied;
    } catch (err) {
      if (err instanceof PluginError) {
        console.error(`sgx build: ${err.message}`);
        return 2;
      }
      console.error(`sgx build: ${err instanceof ConfigError ? err.message : String(err)}`);
      return 2;
    }
    for (const step of config.flow) {
      const name = typeof step === "string" ? step : step.stage;
      if (!stageNames().includes(name)) {
        console.error(`sgx build: ${CONFIG_FILE} names a stage that does not exist: '${name}' (have ${stageNames().join(", ")})`);
        return 2;
      }
    }

    let tasks: TaskSpec[] | undefined;
    if (taskFile) {
      try {
        tasks = parseTaskFile(taskFile === "-" ? await Bun.stdin.text() : readFileSync(taskFile, "utf8"));
      } catch (err) {
        console.error(`sgx build: could not read the tasks (${err instanceof Error ? err.message : String(err)})`);
        return 2;
      }
      if (tasks.length === 0) {
        console.error("sgx build: that task file is empty");
        return 2;
      }
    }

    const budget = flags.values.get("--budget") ? Number(flags.values.get("--budget")) : undefined;
    // `--files` repeats; `parseFlags` keeps the last, so the raw arguments are read for the rest.
    const files = ctx.args.flatMap((arg, i) => (arg === "--files" && ctx.args[i + 1] ? [ctx.args[i + 1]!] : []));
    const opts: RunOptions = {
      config,
      plugins,
      ...(files.length ? { files } : {}),
      ...(tasks ? { tasks } : {}),
      ...(resume ? { resume } : {}),
      ...(flags.bools.has("--plan") ? { planOnly: true } : {}),
      ...(flags.bools.has("--dry-run") ? { dryRun: true } : {}),
      ...(flags.bools.has("--no-judge") ? { asker: null } : {}),
      ...(flags.values.get("--provider") ? { provider: flags.values.get("--provider")! } : {}),
      ...(flags.values.get("--model") ? { model: flags.values.get("--model")! } : {}),
      ...(budget !== undefined && Number.isFinite(budget) ? { budgetUsd: budget } : {}),
    };

    try {
      const result = await withFreshGraph(ctx, (graph) =>
        withSpinner(flags.bools.has("--plan") ? "planning" : "building", () => runBuild(graph, ctx.root, brief, opts)),
      );
      if (ctx.json) ctx.out(JSON.stringify(result));
      else if (opts.planOnly) ctx.out(renderPlan(result.plan, config));
      else if (opts.dryRun) ctx.out(renderBriefs(result));
      else ctx.out(renderRun(result));
      if (opts.planOnly || opts.dryRun) return 0;
      return result.accepted === result.plan.length ? 0 : 1;
    } catch (err) {
      if (err instanceof JevUnavailable || err instanceof PlanError) {
        console.error(`sgx build: ${err.message}`);
        return 2;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (/provider|Claude|Codex|executable|authenticated|no run called/i.test(message)) {
        console.error(`sgx build: ${message}`);
        return 2;
      }
      throw err;
    }
  },
};

/**
 * The profile a run uses: `--profile`, then `SGX_PROFILE`, then whatever the settings or the preset
 * named. Returns the configuration with the cast folded in, or the message to print and stop on.
 */
function withProfile(config: HarnessConfig, root: string, flags: Flags): HarnessConfig | string {
  const wanted = flags.values.get("--profile") ?? process.env[PROFILE_ENV] ?? config.profile;
  if (!wanted) return config;
  const profile = findProfile(config, wanted);
  if (!profile) return `sgx build: no profile called '${wanted}' (have ${Object.keys(profilesOf(config)).join(", ")})`;
  return { ...applyProfile(profile, config, configuredKeys(root, layerOpts(flags))), profile: wanted };
}

/** `sgx build profiles`: the casts this build knows, built-in and declared, and who they call. */
async function profiles(ctx: Ctx, flags: Flags): Promise<number> {
  const config = loadConfig(ctx.root, {}, layerOpts(flags));
  const all = profilesOf(config);
  if (ctx.json) {
    ctx.out(JSON.stringify({ active: flags.values.get("--profile") ?? process.env[PROFILE_ENV] ?? config.profile ?? null, profiles: Object.entries(all).map(([name, p]) => ({ name, ...p })) }));
    return 0;
  }
  ctx.out(renderProfiles(all, flags.values.get("--profile") ?? process.env[PROFILE_ENV] ?? config.profile ?? null, new Set(Object.keys(config.profiles ?? {}))));
  return 0;
}

function overridesOf(flags: Flags): Partial<HarnessConfig> {
  const out: Partial<HarnessConfig> = {};
  const parallel = Number(flags.values.get("--parallel"));
  const attempts = Number(flags.values.get("--attempts"));
  if (Number.isInteger(parallel) && parallel > 0) out.parallel = parallel;
  if (Number.isInteger(attempts) && attempts > 0) out.attempts = attempts;
  const human = flags.values.get("--human");
  if (human === "none" || human === "gates" || human === "all") out.human = human as HumanMode;
  return out;
}

/**
 * `sgx build agents`: the resolution table.
 *
 * Every field says which layer set it — role, tier, kind, env, flag — so "why is this run using
 * opus" has an answer that is read rather than guessed at.
 */
async function agents(ctx: Ctx, flags: Flags): Promise<number> {
  let config = loadConfig(ctx.root, {}, layerOpts(flags));
  const loaded = await loadPlugins(ctx.root, config.plugins ?? []);
  const wanted = flags.values.get("--preset") ?? config.preset;
  if (wanted) {
    const preset = loaded.presets.get(wanted);
    if (!preset) {
      console.error(`sgx build agents: no preset called '${wanted}' (have ${[...loaded.presets.keys()].join(", ")})`);
      return 2;
    }
    config = applyPreset(preset, config, configuredKeys(ctx.root, layerOpts(flags)));
  }
  const applied = withProfile(config, ctx.root, flags);
  if (typeof applied === "string") {
    console.error(applied.replace("sgx build:", "sgx build agents:"));
    return 2;
  }
  config = applied;
  const cliTarget = {
    ...(flags.values.get("--provider") ? { provider: flags.values.get("--provider")! } : {}),
    ...(flags.values.get("--model") ? { model: flags.values.get("--model")! } : {}),
  };
  const sources = configSources(ctx.root, layerOpts(flags));
  const resolved = resolveAll(config, { flags: cliTarget, kinds: [...KINDS] });
  if (ctx.json) {
    ctx.out(JSON.stringify({ ...resolved, sources }));
    return 0;
  }
  ctx.out(renderAgents(resolved, config, sources));
  return 0;
}

/** `--no-global` is the one layer a run may switch off: the rest are the repository's own. */
function layerOpts(flags: Flags): { global?: boolean } {
  return flags.bools.has("--no-global") ? { global: false } : {};
}

/** What this build can be pointed at: the presets, and the plugins that brought them. */
async function presets(ctx: Ctx): Promise<number> {
  const config = loadConfig(ctx.root);
  const loaded = await loadPlugins(ctx.root, config.plugins ?? []);
  if (ctx.json) {
    ctx.out(JSON.stringify({ presets: [...loaded.presets].map(([name, p]) => ({ name, description: p.description })), plugins: loaded.plugins.map((p) => ({ name: p.name, description: p.description ?? "", stages: (p.stages ?? []).map((s) => s.name), planners: Object.keys(p.planners ?? {}) })) }));
    return 0;
  }
  const lines = ["presets"];
  for (const [name, preset] of loaded.presets) lines.push(`  ${name}  ${preset.description}`);
  lines.push("", "plugins");
  for (const plugin of loaded.plugins) {
    const adds = [
      (plugin.stages ?? []).length ? `stages: ${(plugin.stages ?? []).map((s) => s.name).join(", ")}` : "",
      Object.keys(plugin.planners ?? {}).length ? `planners: ${Object.keys(plugin.planners ?? {}).join(", ")}` : "",
      plugin.prepare ? "prepare" : "",
      plugin.report ? "report" : "",
    ].filter(Boolean);
    lines.push(`  ${plugin.name}  ${plugin.description ?? ""}${adds.length ? `\n      ${adds.join("  ·  ")}` : ""}`);
  }
  lines.push("", `stages: ${stageNames().join(", ")}`);
  return ctx.out(lines.join("\n")), 0;
}

function listing(ctx: Ctx): number {
  const runs = listRuns(ctx.root);
  if (ctx.json) ctx.out(JSON.stringify(runs));
  else ctx.out(renderRuns(runs));
  return 0;
}

function inbox(ctx: Ctx, flags: Flags): number {
  const runId = flags.positional[1] ?? listRuns(ctx.root)[0]?.runId;
  if (!runId) {
    console.error("sgx build inbox: no runs yet");
    return 1;
  }
  const entries = readInbox(ctx.root, runId);
  if (ctx.json) ctx.out(JSON.stringify(entries));
  else ctx.out(renderInbox(entries));
  return 0;
}

/** Answer an open question. The next `--resume` of that run carries it into the task's brief. */
function answer(ctx: Ctx, flags: Flags): number {
  const id = flags.positional[1];
  const text = flags.positional.slice(2).join(" ").trim();
  const runId = flags.values.get("--run") ?? listRuns(ctx.root)[0]?.runId;
  if (!id || !text || !runId) {
    console.error('sgx build answer: name a question and its answer — sgx build answer q-1 "use metric units"');
    return 2;
  }
  const entry = readInbox(ctx.root, runId).find((e) => e.id === id);
  if (!entry) {
    console.error(`sgx build answer: ${runId} has no question called '${id}'`);
    return 1;
  }
  appendInbox(ctx.root, runId, { ...entry, status: "answered", answer: text, reason: "answered by a person" });
  ctx.out(`answered ${id} — sgx build --resume ${runId}`);
  return 0;
}

/**
 * Write the defaults, so there is something to edit rather than something to remember.
 *
 * The project file is the default because it is the one that can be committed: `.sgx/` is
 * gitignored whole, so a file there is this machine's alone.
 */
function init(ctx: Ctx, flags: Flags): number {
  const scope = flags.bools.has("--global") ? "global" : flags.bools.has("--local") ? "local" : "project";
  const file = scope === "global" ? join(homedir(), GLOBAL_FILE) : join(ctx.root, scope === "local" ? LOCAL_FILE : PROJECT_FILE);
  if (existsSync(file)) {
    console.error(`sgx build init: ${file} already exists`);
    return 1;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(DEFAULTS, null, 2)}\n`);
  ctx.out(`wrote ${file} (${scope}) — stages: ${stageNames().join(", ")}`);
  return 0;
}
