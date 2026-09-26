/**
 * `sgx trace`: see what sgx did for an agent, in the agent's own UI.
 *
 * While an MCP call runs, a client shows little more than "Calling sgx…". With tracing on, a
 * `PostToolUse` hook on sgx's tools answers with a `systemMessage` — which Claude Code and Codex show
 * to the person, not the model — naming the tool, what it was asked, and what came back:
 *
 * ```text
 * sgx outline src/claude → src/claude/ · 7 files · outline ~1.1k tok (full ~16k) · ~1.1k tok
 * ```
 *
 * Off by default, because it is for the person watching, not for the work. `sgx trace on` turns it on
 * for this repository (a flag file in `.sgx/`), `SGX_TRACE=1` for one session, and every line is also
 * appended to `.sgx/trace.log` for the clients that show no hook messages at all.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "../cli.ts";
import { SGX_DIR } from "../db/graph.ts";
import { estimateTokens, fmtTokens } from "../render/tokens.ts";

export const TRACE_FLAG = "trace";
export const TRACE_LOG = "trace.log";

/** sgx's own tools, however the client prefixes an MCP server's tools. */
const SGX_TOOL = /(?:^|__)sgx__([\w-]+)$/;

export function traceEnabled(root: string, env: Record<string, string | undefined> = process.env): boolean {
  const v = env.SGX_TRACE?.toLowerCase();
  if (v) return !["0", "off", "false", "no"].includes(v);
  return existsSync(join(root, SGX_DIR, TRACE_FLAG));
}

/** The text of a tool result: a string, a list of content blocks, or `{ content: [...] }`. */
function textOf(response: unknown): string {
  if (typeof response === "string") return response;
  const blocks = Array.isArray(response) ? response : response && typeof response === "object" && Array.isArray((response as { content?: unknown }).content) ? (response as { content: unknown[] }).content : [];
  return blocks.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("\n");
}

/** What the call was asked, compactly: the values, not the keys, and never more than a line. */
function argsOf(input: Record<string, unknown>): string {
  const parts = Object.values(input).map((v) => (Array.isArray(v) ? v.join(" ") : typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)));
  const line = parts.join(" ").replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** One trace line for a finished sgx call, or null when it was not one of sgx's tools. */
export function traceLine(tool: string, input: Record<string, unknown>, response: unknown): string | null {
  const name = SGX_TOOL.exec(tool)?.[1];
  if (!name) return null;
  const text = textOf(response);
  // Most sgx answers open with a one-line header that already says what came back; use it when so.
  const head = text.split("\n", 1)[0] ?? "";
  // Otherwise count what came back: one line per hit, less the `· epoch` footer.
  const hits = text.split("\n").filter((l) => l.trim() && !l.startsWith("· epoch")).length;
  const summary = head.includes(" · ") && head.length <= 120 ? `${head} · ` : hits ? `${hits} ${hits === 1 ? "line" : "lines"} · ` : "";
  const args = argsOf(input);
  return `sgx ${name}${args ? ` ${args}` : ""} → ${summary}~${fmtTokens(estimateTokens(text))} tok`;
}

/**
 * The `PostToolUse` hook: a `systemMessage` for the person watching, and a line in the log. Silent
 * when tracing is off or the tool was not sgx's.
 */
export function postTool(root: string, input: { tool_name?: string; tool_input?: Record<string, unknown>; tool_response?: unknown }): string {
  if (!traceEnabled(root)) return "";
  const line = traceLine(input.tool_name ?? "", input.tool_input ?? {}, input.tool_response);
  if (!line) return "";
  try {
    mkdirSync(join(root, SGX_DIR), { recursive: true });
    appendFileSync(join(root, SGX_DIR, TRACE_LOG), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // The message still goes out; the log is a convenience.
  }
  return JSON.stringify({ systemMessage: line });
}

const USAGE = "usage: sgx trace on | off | status | tail [n] [--json]";

/** One parsed `.sgx/trace.log` line. */
export interface TraceEntry {
  at: string;
  tool: string;
  args: string;
  summary: string;
  tokens: string;
}

/** A trace-log line split back into its parts, or null for a line sgx did not write. */
export function parseTraceLine(line: string): TraceEntry | null {
  const m = /^(\S+) sgx ([\w-]+)(?: (.*?))? → (?:(.*) · )?~(\S+) tok$/.exec(line);
  if (!m) return null;
  return { at: m[1]!, tool: m[2]!, args: m[3] ?? "", summary: m[4] ?? "", tokens: m[5]! };
}

export const traceCommand: Command = {
  summary: "show each sgx call in the agent's UI: on, off, status, tail",
  owner: "T7",
  async run(ctx) {
    const [sub = "status", n] = ctx.args;
    const flag = join(ctx.root, SGX_DIR, TRACE_FLAG);
    const log = join(ctx.root, SGX_DIR, TRACE_LOG);
    if (sub === "on") {
      mkdirSync(join(ctx.root, SGX_DIR), { recursive: true });
      writeFileSync(flag, "");
      ctx.out("trace on — each sgx call now shows in the agent's UI (needs the post-tool hook: sgx init --claude or --codex)");
      return 0;
    }
    if (sub === "off") {
      rmSync(flag, { force: true });
      ctx.out("trace off");
      return 0;
    }
    if (sub === "status") {
      const on = traceEnabled(ctx.root);
      if (ctx.json) {
        ctx.out(JSON.stringify({ enabled: on, env: Boolean(process.env.SGX_TRACE), log: existsSync(log) ? log : null }));
        return 0;
      }
      ctx.out(`trace ${on ? "on" : "off"}${process.env.SGX_TRACE ? " (SGX_TRACE)" : ""} · log ${existsSync(log) ? log : "empty"}`);
      return 0;
    }
    if (sub === "tail") {
      const count = n === undefined ? 20 : Number(n);
      if (!Number.isInteger(count) || count < 1) {
        console.error(`sgx trace tail: '${n}' is not a line count; needs an integer >= 1`);
        return 2;
      }
      const lines = existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").filter(Boolean) : [];
      const last = lines.slice(-count);
      if (ctx.json) {
        ctx.out(JSON.stringify(last.map(parseTraceLine).filter((e): e is TraceEntry => e !== null)));
        return 0;
      }
      ctx.out(last.join("\n") || "no sgx calls traced yet");
      return 0;
    }
    console.error(USAGE);
    return 2;
  },
};
