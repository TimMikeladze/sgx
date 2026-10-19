#!/usr/bin/env bun
import pkg from "../package.json" with { type: "json" };
import { resolve } from "node:path";
import { checkCommand, docsCommand, hotspotsCommand, impactCommand, testsCommand, verifyCommand } from "./analysis/cli.ts";
import { hookCommand } from "./claude/hook.ts";
import { guardCommand } from "./claude/guard.ts";
import { traceCommand } from "./claude/trace.ts";
import { initCommand } from "./claude/init.ts";
import { ejectCommand } from "./claude/eject.ts";
import { contextCommand } from "./context/cli.ts";
import { mcpCommand } from "./mcp/server.ts";
import { findCommand, indexCommand, statsCommand } from "./index/cli.ts";
import { searchCommand } from "./index/grep.ts";
import { parseCommand } from "./parse/cli.ts";
import { mapCommand, outlineCommand, showCommand } from "./render/cli.ts";
import { editCommand } from "./watch/edit.ts";
import { shimCommand, shimsCommand } from "./claude/shims.ts";
import { findRoot } from "./root.ts";
import { flavorsCommand } from "./flavors/cli.ts";
import { sourceCommand } from "./sources/cli.ts";
import { gitCommand } from "./git/cli.ts";
import { githubCommand } from "./github/cli.ts";
import { enrichCommand, narrateCommand, whereCommand } from "./semantic/cli.ts";
import { projectCommand, repoCommand, workspaceCommand } from "./workspace/cli.ts";
import { openScope, resolveScope, ScopeError, type OpenScope, type ScopeSelector } from "./workspace/scope.ts";
import { demoCommand, uiCommand } from "./ui/cli.ts";
import { changesCommand, noteCommand, watchCommand } from "./watch/cli.ts";
import { improveCommand } from "./improve/cli.ts";
import { mindmapCommand } from "./map/cli.ts";
import { recallCommand } from "./recall/cli.ts";
import { usageCommand } from "./telemetry/cli.ts";
import { runV2 } from "./v2/cli.ts";
import { outcomeOfExit, recordCliRun } from "./telemetry/record.ts";

export const VERSION: string = pkg.version;

/** Commands that existed and were taken out, so a stale script or muscle memory gets told why. */
const REMOVED_COMMANDS: Record<string, string> = {
  loop: "the agent harness was removed; drive the agent directly and use `sgx verify-edit` to check its change",
  build: "the agent harness was removed; drive the agent directly and use `sgx verify-edit` to check its change",
  hunt: "the agent harness was removed; use `sgx impact` and `sgx context` to find what a change touches",
};

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

/** The error for a command sgx does not know: why, if it was removed, else the nearest name. */
export function unknownCommandMessage(command: string): string {
  const removed = Object.hasOwn(REMOVED_COMMANDS, command) ? REMOVED_COMMANDS[command] : undefined;
  if (removed) return `sgx: '${command}' is no longer a command: ${removed}`;
  const best = Object.keys(COMMANDS)
    .map((name) => ({ name, d: editDistance(command, name) }))
    .filter(({ name, d }) => d <= Math.min(2, Math.max(1, Math.floor(name.length / 3))) || (command.length >= 3 && name.startsWith(command)))
    .sort((a, b) => a.d - b.d)[0];
  const hint = best ? `did you mean \`sgx ${best.name}\`? ` : "";
  return `sgx: unknown command '${command}'. ${hint}Run \`sgx --help\` for the list.`;
}

/** Parsed global flags plus the command's own arguments. */
export interface CliContext {
  command: string;
  /** Positional arguments and unrecognised flags, in order. */
  args: string[];
  root: string;
  json: boolean;
  noRefresh: boolean;
  /** What `--repo/--project/--workspace/--all` asked for; empty means the cwd's repository. */
  scope: ScopeSelector;
  out: (text: string) => void;
}

export interface Command {
  summary: string;
  /** The task that implements the command. */
  owner: string;
  run(ctx: CliContext): Promise<number> | number;
  /**
   * Run over more than one repository. Commands without one reject a wide scope rather than
   * silently answering for a single repo.
   */
  federated?(ctx: CliContext, scope: OpenScope): Promise<number> | number;
  /** The command resolves `ctx.scope` itself (the UI server holds the graphs for its lifetime). */
  ownScope?: boolean;
}

/** Command table in the order of docs/spec.md §11. Later tasks replace stubs. */
export const COMMANDS: Record<string, Command> = {
  init: initCommand,
  eject: ejectCommand,
  index: indexCommand,
  watch: watchCommand,
  find: findCommand,
  search: searchCommand,
  outline: outlineCommand,
  show: showCommand,
  edit: editCommand,
  map: mapCommand,
  mindmap: mindmapCommand,
  flavors: flavorsCommand,
  context: contextCommand,
  impact: impactCommand,
  tests: testsCommand,
  check: checkCommand,
  "verify-edit": verifyCommand,
  docs: docsCommand,
  source: sourceCommand,
  hotspots: hotspotsCommand,
  changes: changesCommand,
  note: noteCommand,
  stats: statsCommand,
  enrich: enrichCommand,
  where: whereCommand,
  narrate: narrateCommand,
  recall: recallCommand,
  git: gitCommand,
  github: githubCommand,
  workspace: workspaceCommand,
  project: projectCommand,
  repo: repoCommand,
  mcp: mcpCommand,
  usage: usageCommand,
  improve: improveCommand,
  hook: hookCommand,
  guard: guardCommand,
  shims: shimsCommand,
  trace: traceCommand,
  ui: uiCommand,
  demo: demoCommand,
};

/** The redesign's commands (docs/v2/design.md); hidden until they replace the table above. */
const v2Command: Command = { summary: "the v2 redesign: ask, brief, note, review, sessions, areas, ui", owner: "v2", ownScope: true, run: (ctx) => runV2(ctx.root, ctx.args, ctx.out, ctx.json) };

/** Developer commands: runnable, but not part of the spec's command table or the help text. */
export const HIDDEN_COMMANDS: Record<string, Command> = { parse: parseCommand, status: statsCommand, shim: shimCommand, v2: v2Command };

export function helpText(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((c) => c.length));
  const lines = Object.entries(COMMANDS).map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`);
  return [
    `sgx ${VERSION} · a live code knowledge graph for agents and people`,
    "",
    "usage: sgx <command> [--root <dir>] [--repo <name>] [--project <name>] [--workspace <name>] [--all] [--json]",
    "",
    "commands:",
    ...lines,
    "",
    "options:",
    "  --root <dir>   repository root (default: nearest ancestor with .git, else cwd)",
    "  --repo <name>  one registered repository (slug, project/slug or path)",
    "  --project <p>  every repository in a project",
    "  --workspace <w> every repository in a workspace",
    "  --all          every repository in the active workspace (--all-repos where a command owns --all)",
    "  --json         machine-readable output",
    "  --no-refresh   skip the freshness pass before the command",
    "  --help, -h     show help",
    "  --version, -v  print the version",
  ].join("\n");
}

const SCOPE_FLAGS = new Map<string, "repo" | "project" | "workspace">([
  ["--repo", "repo"],
  ["--project", "project"],
  ["--workspace", "workspace"],
]);

/**
 * Commands that define a flag the scope resolver would otherwise claim. `sgx check --all` has meant
 * "every finding" since v0.1 and `sgx github prs --all` means "every state"; the registry commands
 * take `--workspace` and `--project` as their own arguments. `--all-repos` always means the scope,
 * whatever the command.
 */
const OWN_FLAGS: Record<string, readonly string[]> = {
  workspace: ["--workspace", "--project", "--all"],
  project: ["--workspace", "--project", "--all"],
  repo: ["--workspace", "--project", "--all"],
  check: ["--all"],
  github: ["--all"],
};

/** The command name, skipping global flags and their values, so flag parsing can depend on it. */
function commandName(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (!a.startsWith("-")) return a;
    if (a === "--root" || SCOPE_FLAGS.has(a)) i++;
  }
  return "";
}

/**
 * A scope flag was given. One repository narrows to that repository and takes the ordinary path;
 * several need the command's `federated` implementation.
 */
async function runScoped(cmd: Command, ctx: CliContext): Promise<number> {
  if (cmd.ownScope) return cmd.run(ctx);
  let scope;
  try {
    scope = resolveScope(ctx.root, ctx.scope);
  } catch (err) {
    if (err instanceof ScopeError) {
      console.error(`sgx: ${err.message}`);
      return 2;
    }
    throw err;
  }
  if (scope.targets.length === 1) {
    const target = scope.targets[0]!;
    scope.close();
    if (!target.present) {
      console.error(`sgx: '${target.slug}' is registered at ${target.root}, which is not there`);
      return 1;
    }
    return cmd.run({ ...ctx, root: target.root });
  }
  if (!cmd.federated) {
    scope.close();
    console.error(`sgx ${ctx.command}: works on one repository at a time; drop --all/--project/--workspace or pass --repo <name>`);
    return 2;
  }
  const open = openScope(scope);
  try {
    return await cmd.federated(ctx, open);
  } finally {
    open.close();
  }
}

/** Run the CLI; returns the process exit code. */
export async function main(argv: string[], out: (text: string) => void = (t) => console.log(t)): Promise<number> {
  let json = false;
  let noRefresh = false;
  let rootArg: string | undefined;
  let help = false;
  let version = false;
  const scope: ScopeSelector = {};
  const rest: string[] = [];
  const owned = new Set(OWN_FLAGS[commandName(argv)] ?? []);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { rest.push(...argv.slice(i)); break; }
    if (a === "--json") json = true;
    else if (a === "--no-refresh") noRefresh = true;
    else if (a === "--help" || a === "-h") help = true;
    else if (a === "--version" || a === "-v") version = true;
    else if (a === "--root") {
      const v = argv[++i];
      if (v === undefined) {
        console.error("sgx: --root needs a directory");
        return 2;
      }
      rootArg = v;
    } else if (a.startsWith("--root=")) rootArg = a.slice("--root=".length);
    else if (a === "--all-repos") scope.all = true;
    else if (a === "--all" && !owned.has("--all")) scope.all = true;
    else if (SCOPE_FLAGS.has(a) && !owned.has(a)) {
      const v = argv[++i];
      if (v === undefined) {
        console.error(`sgx: ${a} needs a name`);
        return 2;
      }
      scope[SCOPE_FLAGS.get(a)!] = v;
    } else if (SCOPE_FLAGS.has(a.split("=")[0] ?? "") && !owned.has(a.split("=")[0] ?? "")) {
      const [name, ...value] = a.split("=");
      scope[SCOPE_FLAGS.get(name!)!] = value.join("=");
    } else rest.push(a);
  }

  if (version) {
    out(json ? JSON.stringify({ version: VERSION }) : VERSION);
    return 0;
  }
  const [command, ...args] = rest;
  if (help || command === undefined || command === "help") {
    out(helpText());
    return command === undefined && !help ? 2 : 0;
  }
  const cmd = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : Object.hasOwn(HIDDEN_COMMANDS, command) ? HIDDEN_COMMANDS[command] : undefined;
  if (!cmd) {
    console.error(unknownCommandMessage(command));
    return 2;
  }
  const root = rootArg !== undefined ? resolve(rootArg) : findRoot();
  // The CLI is the other way an agent reaches the graph, so runs are recorded like tool calls
  // (docs/telemetry.md). Wrapping `out` measures what the command actually printed.
  let outBytes = 0;
  let firstLine = "";
  const measured = (text: string) => {
    outBytes += Buffer.byteLength(text);
    if (!firstLine && text.trim()) firstLine = text.split("\n")[0] ?? "";
    out(text);
  };
  const ctx: CliContext = { command, args, root, json, noRefresh, scope, out: measured };
  // A command has only an exit code to say what happened, so its own stderr is the reason the
  // trace shows (docs/telemetry.md). The wrapper still writes everything through.
  const realError = console.error;
  let reason = "";
  console.error = (...parts: unknown[]) => {
    const text = parts.map((p) => (typeof p === "string" ? p : String(p))).join(" ");
    if (text.trim()) reason = text.split("\n")[0] ?? "";
    realError(...parts);
  };
  const started = performance.now();
  const wide = scope.all || scope.repo !== undefined || scope.project !== undefined || scope.workspace !== undefined;
  try {
    const code = await (wide ? runScoped(cmd, ctx) : cmd.run(ctx));
    const outcome = outcomeOfExit(code);
    // A finding usually reports itself on stdout (`no matches`, the drift table); misuse goes to stderr.
    recordCliRun(root, { command, tool: command, args: args.join(" "), ms: performance.now() - started, outcome, ...(outcome === "ok" ? {} : { error: reason || firstLine }), outBytes });
    return code;
  } catch (err) {
    recordCliRun(root, { command, tool: command, args: args.join(" "), ms: performance.now() - started, outcome: "error", error: err instanceof Error ? err.message : String(err) });
    throw err;
  } finally {
    console.error = realError;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
