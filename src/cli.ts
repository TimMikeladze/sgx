#!/usr/bin/env bun
import pkg from "../package.json" with { type: "json" };
import { resolve } from "node:path";
import { parseCommand } from "./parse/cli.ts";
import { findRoot } from "./root.ts";

export const VERSION: string = pkg.version;

/** Parsed global flags plus the command's own arguments. */
export interface CliContext {
  command: string;
  /** Positional arguments and unrecognised flags, in order. */
  args: string[];
  root: string;
  json: boolean;
  noRefresh: boolean;
  out: (text: string) => void;
}

export interface Command {
  summary: string;
  /** The task that implements the command; stubs report it. */
  owner: string;
  run(ctx: CliContext): Promise<number> | number;
}

function stub(summary: string, owner: string): Command {
  return {
    summary,
    owner,
    run(ctx) {
      const message = `cairn ${ctx.command}: not implemented yet (${owner})`;
      if (ctx.json) ctx.out(JSON.stringify({ error: message }));
      else console.error(message);
      return 2;
    },
  };
}

/** Command table in the order of docs/spec.md §11. Later tasks replace stubs. */
export const COMMANDS: Record<string, Command> = {
  init: stub("create .cairn/, run the first index (--claude wires Claude Code)", "T7"),
  index: stub("index or refresh the repository", "T3"),
  watch: stub("keep the graph current while files change", "T6"),
  find: stub("search symbols by name", "T3"),
  outline: stub("skeleton of a file or directory", "T4"),
  show: stub("full source of symbols by handle", "T4"),
  map: stub("budgeted repo map", "T4"),
  context: stub("pack task-relevant context into a token budget", "T4"),
  impact: stub("callers, tests and co-change for a target or the diff", "T5"),
  tests: stub("test files to run for a target or the diff", "T5"),
  check: stub("edit-time guard findings", "T5"),
  hotspots: stub("churn x complexity x fan-in ranking", "T5"),
  changes: stub("change feed since an epoch", "T6"),
  note: stub("attach a note to a symbol", "T6"),
  stats: stub("counts, languages, epoch and timings", "T3"),
  mcp: stub("MCP server on stdio", "T7"),
  hook: stub("Claude Code hooks: session-start, post-edit", "T7"),
  ui: stub("local web UI", "T10"),
  demo: stub("index cairn's own repository and serve the UI", "T10"),
};

/** Developer commands: runnable, but not part of the spec's command table or the help text. */
export const HIDDEN_COMMANDS: Record<string, Command> = { parse: parseCommand };

export function helpText(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((c) => c.length));
  const lines = Object.entries(COMMANDS).map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`);
  return [
    `cairn ${VERSION} · a live code knowledge graph for agents and people`,
    "",
    "usage: cairn <command> [--root <dir>] [--json] [--no-refresh]",
    "",
    "commands:",
    ...lines,
    "",
    "options:",
    "  --root <dir>   repository root (default: nearest ancestor with .git, else cwd)",
    "  --json         machine-readable output",
    "  --no-refresh   skip the freshness pass before the command",
    "  --help, -h     show help",
    "  --version, -v  print the version",
  ].join("\n");
}

/** Run the CLI; returns the process exit code. */
export async function main(argv: string[], out: (text: string) => void = (t) => console.log(t)): Promise<number> {
  let json = false;
  let noRefresh = false;
  let rootArg: string | undefined;
  let help = false;
  let version = false;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") json = true;
    else if (a === "--no-refresh") noRefresh = true;
    else if (a === "--help" || a === "-h") help = true;
    else if (a === "--version" || a === "-v") version = true;
    else if (a === "--root") {
      const v = argv[++i];
      if (v === undefined) {
        console.error("cairn: --root needs a directory");
        return 2;
      }
      rootArg = v;
    } else if (a.startsWith("--root=")) rootArg = a.slice("--root=".length);
    else rest.push(a);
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
    console.error(`cairn: unknown command '${command}'\n\n${helpText()}`);
    return 2;
  }
  const root = rootArg !== undefined ? resolve(rootArg) : findRoot();
  return cmd.run({ command, args, root, json, noRefresh, out });
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
