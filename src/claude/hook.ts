import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { check, renderCheck, type Finding } from "../analysis/check.ts";
import type { Command } from "../cli.ts";
import { openGraph, SGX_DIR, type Graph } from "../db/graph.ts";
import { coverage } from "../semantic/store.ts";
import { indexRepo } from "../index/indexer.ts";
import { DEFAULT_MAP_BUDGET, repoMap } from "../render/map.ts";
import { ROUTING_LINE } from "../mcp/instructions.ts";
import { readGuidance } from "../improve/guidance.ts";
import { resetLedgers } from "../watch/ledger.ts";

/**
 * The JSON a hook receives on stdin; every field is optional because hooks must never fail on shape.
 * Claude Code and Codex share this contract (`tool_name`, `tool_input`, and `hookSpecificOutput` on
 * the way back), so one implementation serves both — they differ only in which key holds the path.
 */
interface HookInput {
  source?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: { file_path?: unknown; notebook_path?: unknown; path?: unknown };
}

/**
 * Claude Code and Codex write the hook JSON and close stdin in one go, so the read ends at once. A
 * caller that leaves stdin open — a shell pipeline, someone running the hook by hand — would otherwise
 * block forever, so the wait is bounded and a stdin that never closes is treated as no input.
 */
const STDIN_WAIT_MS = 2_000;

async function readInput(): Promise<HookInput> {
  if (process.stdin.isTTY) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      Bun.stdin.text(),
      new Promise<null>((done) => {
        timer = setTimeout(() => done(null), STDIN_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    if (raw === null) return {};
    const text = raw.trim();
    const parsed: unknown = text ? JSON.parse(text) : {};
    return parsed && typeof parsed === "object" ? (parsed as HookInput) : {};
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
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
    // Clients that ignore the MCP server instructions still read this; the map alone does not redirect grep.
    const lines = [ROUTING_LINE, "", map.text];
    if (errors.length > 0) lines.push("", `open errors (${errors.length}):`, ...errors.map(findingLine));
    const stale = staleNote(graph);
    if (stale) lines.push("", stale);
    // The same learned block the MCP server carries, for clients that ignore server instructions.
    const learned = readGuidance(root);
    if (learned) lines.push("", learned);
    return lines.join("\n");
  } finally {
    graph.close();
  }
}

const findingLine = (f: Finding): string => `error ${f.rule} ${f.line === null ? f.path : `${f.path}:${f.line}`} ${f.message}`;

/** Concepts drift as code is edited, and nothing re-judges automatically. Say so once per session. */
function staleNote(graph: Graph): string {
  const c = coverage(graph);
  if (c.judged === 0) return c.eligible > 0 ? `semantic layer: not built (${c.eligible.toLocaleString("en-US")} symbols) — \`sgx enrich\`` : "";
  if (c.stale === 0) return "";
  return `semantic layer: ${c.stale.toLocaleString("en-US")} of ${(c.judged + c.stale).toLocaleString("en-US")} symbols are stale — \`sgx enrich\``;
}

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
  const raw = input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path;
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
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `sgx check ${rel}\n${renderCheck(result)}` } });
  } finally {
    graph.close();
  }
}

const USAGE = "usage: sgx hook session-start | post-edit [--git-only]  (reads Claude Code's hook JSON on stdin)";

/**
 * Whether the hook should run here at all. Globally installed hooks (`sgx init --global`) fire in
 * every directory an agent is started in, including `$HOME` and scratch dirs, and indexing those is
 * wrong — so with `--git-only` the hook is silent unless this is a git repository or already has a
 * graph. `SGX_DISABLE` turns sgx off anywhere, global wiring or not.
 */
export function hookApplies(root: string, gitOnly: boolean): boolean {
  if (process.env.SGX_DISABLE) return false;
  if (!gitOnly) return true;
  return existsSync(join(root, ".git")) || existsSync(join(root, SGX_DIR));
}

export const hookCommand: Command = {
  summary: "Claude Code hooks: session-start, post-edit",
  owner: "T7",
  async run(ctx) {
    const [which] = ctx.args;
    const gitOnly = ctx.args.includes("--git-only");
    if (which !== "session-start" && which !== "post-edit") {
      console.error(USAGE);
      return 2;
    }
    if (!hookApplies(ctx.root, gitOnly)) return 0;
    try {
      const input = await readInput();
      const text = which === "session-start" ? await sessionStart(ctx.root, input) : await postEdit(ctx.root, input);
      if (text) ctx.out(text);
    } catch (err) {
      // A hook must never break the agent's turn: report on stderr and succeed.
      console.error(`sgx hook ${which}:`, err instanceof Error ? err.message : err);
    }
    return 0;
  },
};
