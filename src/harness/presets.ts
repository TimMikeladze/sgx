/**
 * The plugins this build ships with — and the proof that the plugin surface is enough.
 *
 * `ship` is `jev-ship`'s shape as configuration: nothing in it is code. `port` is the interesting
 * one, because `jev-port` is a *pipeline* around a build — survey the repository, decide what to
 * port, then delegate to ship — and it is written here with a run hook, a deterministic planner and
 * a report, on the same engine, with no new loop.
 *
 * The port planner is the argument for the whole design: jev-port asks an agent to propose what to
 * port and in what order. sgx already knows. One task per source file, ordered so a file's
 * dependencies are ported before it, each task carrying its own covering tests as its acceptance —
 * arithmetic over the graph, and not one token.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { impact, testFilesFor } from "../analysis/impact.ts";
import type { Graph } from "../db/graph.ts";
import { stackOf } from "./facts.ts";
import { definePlugin, registerPlugin, type RunContext } from "./plugin.ts";
import { bunAppPlugin } from "./plugins/bun-app.ts";
import type { TaskSpec } from "./types.ts";

/** `jev-ship`'s loop, as a preset: plan, route, work, verify, review, finish, commit. */
export const shipPlugin = definePlugin({
  name: "ship",
  description: "jev-ship's shape: a planned task graph, a reviewer before the decision, one commit per task",
  presets: {
    ship: {
      description: "plan → route → work → verify → review → finish → commit, with a typecheck",
      config: {
        flow: ["route", "hunt", "context", "work", "verify", "review", "finish", "commit"],
        checks: [
          { name: "tests", kind: "tests" },
          { name: "drift", kind: "drift" },
        ],
        attempts: 3,
        parallel: 2,
      },
    },
    /** The defect loop, named — `sgx loop` is this preset with one task. */
    fix: {
      description: "one defect: locate, route, bisect on retry, verify, decide",
      config: {
        flow: ["route", "hunt", "context", "work", "verify", "finish", "commit"],
        attempts: 3,
        parallel: 1,
      },
    },
  },
});

/** How many covering tests a port task carries. A file everything reaches has too many to list. */
export const PORT_TESTS = 6;

/** What a port run writes down before it starts: the stack, the files, and what covers them. */
export interface Survey {
  stack: string[];
  files: { path: string; symbols: number; tests: string[]; callers: string[] }[];
}

/**
 * The deterministic survey: which files are in scope, what covers each, and which of them each one
 * depends on. `jev-port`'s SURVEY stage, except that nothing is asked of a model.
 */
export function survey(graph: Graph, files: string[]): Survey {
  const inScope = new Set(files);
  const rows = files.map((path) => {
    const ids = graph
      .stmt<{ id: number }, string[]>("SELECT s.id AS id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ?")
      .all(path)
      .map((r) => r.id);
    // A file's dependants tell us what must not move before it does; restricted to the port's own
    // scope, that is the order to port them in.
    const blast = ids.length ? impact(graph, ids.map((id) => ({ id }) as never)) : null;
    const callers = [...new Set((blast?.callers ?? []).map((c) => c.path))].filter((p) => p !== path && inScope.has(p));
    // A file reached from everywhere is covered by everything, and a list of forty test files is
    // not an oracle anyone can act on: the ones beside it come first, then the rest, capped.
    const dir = path.slice(0, path.lastIndexOf("/") + 1);
    const tests = ids.length ? testFilesFor(graph, ids) : [];
    const ranked = [...tests].sort((a, b) => Number(b.startsWith(dir)) - Number(a.startsWith(dir)) || a.localeCompare(b));
    return { path, symbols: ids.length, tests: ranked.slice(0, PORT_TESTS), callers };
  });
  return { stack: stackOf(graph), files: rows };
}

/** Every indexed file under a prefix, or matching a glob. The scope of a port, without a model. */
export function filesInScope(graph: Graph, patterns: string[]): string[] {
  const all = graph.stmt<{ path: string }, []>("SELECT path FROM files ORDER BY path").all().map((r) => r.path);
  if (patterns.length === 0) return all;
  const globs = patterns.map((p) => new Bun.Glob(p.includes("*") ? p : `${p.replace(/\/$/, "")}/**`));
  return all.filter((path) => patterns.includes(path) || globs.some((g) => g.match(path)));
}

/**
 * `jev-port`'s BUILD, planned from the graph.
 *
 * One task per file in scope, in dependency order, each with the tests that already cover it as
 * its acceptance — which is exactly jev-port's premise (the original's recorded behaviour is the
 * oracle) expressed against a repository sgx has already read.
 */
export function portTasks(graph: Graph, brief: string, files: string[]): TaskSpec[] {
  const found = survey(graph, files);
  const idOf = (path: string) => `port-${path.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
  const ported = found.files.filter((f) => f.symbols > 0);
  const inPlan = new Set(ported.map((f) => f.path));
  // A file is ported before the files that call it, so every caller is rewritten against a port
  // that already exists rather than against one that is about to change under it.
  const deps = new Map<string, string[]>();
  for (const f of ported) {
    for (const caller of f.callers) {
      if (!inPlan.has(caller)) continue;
      deps.set(caller, [...(deps.get(caller) ?? []), idOf(f.path)]);
    }
  }
  return ported
    .map((f) => ({
      id: idOf(f.path),
      title: `port ${f.path}`,
      kind: "feature" as const,
      brief: [
        brief,
        "",
        `Port ${f.path}. Keep the behaviour identical: the tests that cover it are the oracle, and they must pass unchanged.`,
        f.tests.length ? `Covered by: ${f.tests.join(", ")}` : "Nothing covers it yet — write the test that pins its current behaviour first, then port it.",
      ].join("\n"),
      files: [f.path, ...f.tests],
      ...(deps.get(f.path)?.length ? { deps: deps.get(f.path)! } : {}),
      acceptance: `${f.path} behaves as it did before: ${f.tests.length ? f.tests.join(", ") : "its new test"} pass, and nothing else changed.`,
    }));
}

/** `jev-port` as a plugin: a survey before the run, a planner instead of an agent, a report after. */
export const portPlugin = definePlugin({
  name: "port",
  description: "port or migrate files with their existing tests as the oracle; the plan comes from the graph",
  presets: {
    port: {
      description: "one task per file in scope, in dependency order, verified against the tests that already cover it",
      config: {
        planner: "port",
        plugins: ["port"],
        flow: ["route", "context", "work", "verify", "finish", "commit"],
        checks: [
          { name: "tests", kind: "tests" },
          { name: "drift", kind: "drift" },
        ],
        attempts: 2,
        parallel: 2,
      },
    },
  },
  planners: {
    port: (ctx: RunContext) => portTasks(ctx.graph, ctx.brief, filesInScope(ctx.graph, ctx.files)),
  },
  prepare(ctx: RunContext) {
    // The survey is evidence: what was in scope, what covered it, and what it depended on. It is
    // written before any worker runs, so a person can read the plan's reasoning afterwards.
    const found = survey(ctx.graph, filesInScope(ctx.graph, ctx.files));
    writeFileSync(join(ctx.store(), "survey.json"), `${JSON.stringify(found, null, 2)}\n`);
    ctx.log("survey", { files: found.files.length, stack: found.stack.join(", ") });
  },
  report(ctx: RunContext, summary) {
    const uncovered = survey(ctx.graph, filesInScope(ctx.graph, ctx.files)).files.filter((f) => f.symbols > 0 && f.tests.length === 0);
    return [
      `port: ${summary.accepted} file${summary.accepted === 1 ? "" : "s"} on ${summary.branch}`,
      uncovered.length ? `${uncovered.length} had nothing covering them before the port: ${uncovered.slice(0, 5).map((f) => f.path).join(", ")}` : "every ported file had a test as its oracle",
    ].join("\n");
  },
});

registerPlugin(shipPlugin);
registerPlugin(portPlugin);
registerPlugin(bunAppPlugin);
