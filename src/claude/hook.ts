import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { check, renderCheck, type Finding } from "../analysis/check.ts";
import type { Command } from "../cli.ts";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { DEFAULT_MAP_BUDGET, repoMap } from "../render/map.ts";
import { resetLedgers } from "../watch/ledger.ts";

/** The JSON Claude Code pipes to a hook on stdin; every field is optional because hooks must never fail on shape. */
interface HookInput {
  source?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: { file_path?: unknown; notebook_path?: unknown };
}

async function readInput(): Promise<HookInput> {
  if (process.stdin.isTTY) return {};
  try {
    const raw = (await Bun.stdin.text()).trim();
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? (parsed as HookInput) : {};
  } catch {
    return {};
  }
}

/** Repo map plus open errors, printed as plain text (SessionStart stdout becomes context); on `compact` the ledger is reset first. */
export async function sessionStart(root: string, input: HookInput): Promise<string> {
  const graph = openGraph(root);
  try {
    await indexRepo(graph);
    if (input.source === "compact") resetLedgers(graph);
    const map = repoMap(graph, { budget: DEFAULT_MAP_BUDGET });
    const errors = (await check(graph, { mode: "diff" })).findings.filter((f) => f.severity === "error");
    const lines = [map.text];
    if (errors.length > 0) lines.push("", `open errors (${errors.length}):`, ...errors.map(findingLine));
    return lines.join("\n");
  } finally {
    graph.close();
  }
}

const findingLine = (f: Finding): string => `error ${f.rule} ${f.line === null ? f.path : `${f.path}:${f.line}`} ${f.message}`;

/** Symlinks resolved (macOS temp dirs live behind one), tolerating a file that no longer exists. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

/**
 * Re-index just the edited file, run `check --file`, and return the hook JSON when there are findings
 * (`""` when clean, or when the edit is outside the repo). Once indexed, only the given file is touched: no directory walk, no git mining.
 */
export async function postEdit(root: string, input: HookInput): Promise<string> {
  const raw = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (typeof raw !== "string" || raw === "") return "";
  const rel = relative(real(root), real(isAbsolute(raw) ? raw : resolve(root, raw))).replaceAll("\\", "/");
  if (rel === "" || rel.startsWith("../") || rel === "..") return "";
  const graph = openGraph(root);
  try {
    // A repo that was never indexed gets the full pass once; after that only the edited file is touched.
    const empty = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files").get()!.n === 0;
    await indexRepo(graph, empty ? {} : { files: [rel], skipGit: true });
    const result = await check(graph, { mode: "diff", file: rel });
    if (result.findings.length === 0) return "";
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `cairn check ${rel}\n${renderCheck(result)}` } });
  } finally {
    graph.close();
  }
}

const USAGE = "usage: cairn hook session-start | post-edit  (reads Claude Code's hook JSON on stdin)";

export const hookCommand: Command = {
  summary: "Claude Code hooks: session-start, post-edit",
  owner: "T7",
  async run(ctx) {
    const [which] = ctx.args;
    if (which !== "session-start" && which !== "post-edit") {
      console.error(USAGE);
      return 2;
    }
    try {
      const input = await readInput();
      const text = which === "session-start" ? await sessionStart(ctx.root, input) : await postEdit(ctx.root, input);
      if (text) ctx.out(text);
    } catch (err) {
      // A hook must never break the agent's turn: report on stderr and succeed.
      console.error(`cairn hook ${which}:`, err instanceof Error ? err.message : err);
    }
    return 0;
  },
};
