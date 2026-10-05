import { existsSync } from "node:fs";
import { join } from "node:path";
import { DB_FILE, openGraph, SGX_DIR, type Graph } from "../db/graph.ts";
import { estimateTokens } from "../render/tokens.ts";
import { ledgerSavings } from "../watch/ledger.ts";
import { detectAgent, normalizeAgent } from "./agent.ts";

/** Arguments are the interesting part of a call; they are kept short and never leave the machine. */
export const ARGS_MAX = 240;
/** Rows kept before the oldest are dropped. */
export const MAX_CALLS = 50_000;
/** Writes between retention passes. */
export const PRUNE_EVERY = 500;
/** Calls held while the graph is still opening; beyond this the oldest are dropped. */
export const PENDING_MAX = 64;

export type Surface = "mcp" | "cli";

/**
 * What the call did, not merely whether it exited 0 (docs/telemetry.md). `check` exits 1 because it
 * found drift and `where` because nothing matched: those are findings, and counting them as errors
 * made a healthy repository read as a third broken.
 */
/** `recovered`: the tool failed and auto mode answered anyway (docs/routing.md) — an answer, but one worth counting. */
export type Outcome = "ok" | "finding" | "error" | "recovered";

/** Exit codes carry the meaning the whole CLI already used: 1 is a negative answer, 2+ is misuse. */
export function outcomeOfExit(code: number): Outcome {
  if (code === 0) return "ok";
  return code === 1 ? "finding" : "error";
}

export interface CallRecord {
  tool: string;
  args?: unknown;
  /** Wall time in milliseconds. */
  ms: number;
  /** Derived from `outcome` when it is given; kept for callers that only know pass or fail. */
  ok?: boolean;
  outcome?: Outcome;
  error?: string;
  /** The response text the caller received; its bytes and token estimate are what sgx cost the agent. */
  out?: string;
  outBytes?: number;
  outTokens?: number;
  savedBytes?: number;
  ts?: number;
}

/** `SGX_USAGE=0` (or `false`/`off`) turns recording off everywhere. */
export function usageEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.SGX_USAGE ?? "").toLowerCase();
  return v !== "0" && v !== "false" && v !== "off" && v !== "no";
}

export function clipArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  let text: string;
  try {
    text = typeof args === "string" ? args : JSON.stringify(args);
  } catch {
    return "";
  }
  if (!text || text === "{}") return "";
  return text.length > ARGS_MAX ? `${text.slice(0, ARGS_MAX - 1)}…` : text;
}

/**
 * Writes one row per tool call plus a rolling per-session summary (docs/telemetry.md). A recorder
 * belongs to one session; `session` is the MCP session uuid or `cli:<ppid>`.
 *
 * Telemetry must never be why a tool call fails: every write is wrapped and a failure is dropped.
 */
export class UsageRecorder {
  private seq = 0;
  private opened = false;
  private writes = 0;
  /** Calls made before the graph was open; written as soon as one is (docs/telemetry.md). */
  private pending: CallRecord[] = [];

  constructor(
    readonly session: string,
    readonly surface: Surface,
    private client: { name: string; version: string } = { name: "", version: "" },
  ) {}

  /** Late-arriving identity: MCP `clientInfo` is only known once the client has initialized. */
  /** The normalized client name (`claude-code`, `codex`, …), empty before `initialize`. */
  clientName(): string {
    return this.client.name;
  }

  setClient(name: string, version: string): void {
    const slug = normalizeAgent(name);
    if (!slug || (this.client.name === slug && this.client.version === version)) return;
    this.client = { name: slug, version };
    this.opened = false;
  }

  /** Continue the ordinals of a session that earlier processes already recorded against. */
  resume(graph: Graph): void {
    try {
      this.seq = graph.stmt<{ seq: number | null }, [string]>("SELECT max(seq) AS seq FROM tool_calls WHERE session = ?").get(this.session)?.seq ?? 0;
      this.opened = false;
    } catch {
      this.seq = 0;
    }
  }

  /** Bytes the session ledger has kept out of responses so far; a call's saving is the delta. */
  savedSoFar(graph: Graph): number {
    try {
      return ledgerSavings(graph).bytes;
    } catch {
      return 0;
    }
  }

  record(graph: Graph | undefined, call: CallRecord): void {
    if (!usageEnabled()) return;
    if (!graph) {
      // A cold session's first calls arrive while the repository is still indexing; hold them.
      this.pending.push({ ...call, ts: call.ts ?? Date.now() });
      if (this.pending.length > PENDING_MAX) this.pending.shift();
      return;
    }
    if (this.pending.length) {
      const held = this.pending;
      this.pending = [];
      for (const p of held) this.write(graph, p);
    }
    this.write(graph, call);
  }

  private write(graph: Graph, call: CallRecord): void {
    try {
      const ts = call.ts ?? Date.now();
      const outBytes = call.outBytes ?? (call.out ? Buffer.byteLength(call.out) : 0);
      const outTokens = call.outTokens ?? (call.out ? estimateTokens(call.out) : estimateTokens("x".repeat(outBytes)));
      const savedBytes = Math.max(0, call.savedBytes ?? 0);
      const outcome: Outcome = call.outcome ?? (call.ok === false ? "error" : "ok");
      const ok = outcome !== "error";
      const seq = ++this.seq;
      graph.tx(() => {
        if (!this.opened) {
          graph.stmt(
            `INSERT INTO tool_sessions (id, surface, client, client_ver, started_ts, last_ts, calls, errors, out_bytes, saved_bytes)
             VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0)
             ON CONFLICT(id) DO UPDATE SET client = excluded.client, client_ver = excluded.client_ver`,
          ).run(this.session, this.surface, this.client.name, this.client.version, ts, ts);
          this.opened = true;
        }
        graph.stmt(
          `INSERT INTO tool_calls (session, seq, ts, tool, surface, client, args, ms, ok, outcome, error, out_bytes, out_tokens, saved_bytes, epoch)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          this.session,
          seq,
          ts,
          call.tool,
          this.surface,
          this.client.name,
          clipArgs(call.args),
          Math.round(call.ms * 1000) / 1000,
          ok ? 1 : 0,
          outcome,
          (call.error ?? "").slice(0, ARGS_MAX),
          outBytes,
          outTokens,
          savedBytes,
          graph.epoch(),
        );
        graph.stmt(
          `UPDATE tool_sessions SET last_ts = ?, calls = calls + 1, errors = errors + ?, findings = findings + ?, out_bytes = out_bytes + ?, saved_bytes = saved_bytes + ?
           WHERE id = ?`,
        ).run(ts, outcome === "error" ? 1 : 0, outcome === "finding" ? 1 : 0, outBytes, savedBytes, this.session);
      });
      if (++this.writes % PRUNE_EVERY === 0) pruneUsage(graph);
    } catch {
      // A telemetry write is never worth failing a tool call over.
    }
  }

  /** Time `fn`, record the outcome either way, and return (or rethrow) what it produced. */
  async around<T>(graph: Graph | undefined, tool: string, args: unknown, fn: () => Promise<T> | T, describe: (value: T) => { text: string; ok: boolean }): Promise<T> {
    const started = performance.now();
    const savedBefore = graph ? this.savedSoFar(graph) : 0;
    try {
      const value = await fn();
      const { text, ok } = describe(value);
      this.record(graph, { tool, args, ms: performance.now() - started, ok, out: text, savedBytes: graph ? this.savedSoFar(graph) - savedBefore : 0 });
      return value;
    } catch (err) {
      this.record(graph, { tool, args, ms: performance.now() - started, ok: false, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }
}

/** Drop the oldest calls beyond `MAX_CALLS`, and any session left with none. */
export function pruneUsage(graph: Graph, max = MAX_CALLS): number {
  const count = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM tool_calls").get()?.n ?? 0;
  if (count <= max) return 0;
  const drop = count - max;
  graph.tx(() => {
    graph.stmt("DELETE FROM tool_calls WHERE id IN (SELECT id FROM tool_calls ORDER BY id ASC LIMIT ?)").run(drop);
    graph.stmt("DELETE FROM tool_sessions WHERE id NOT IN (SELECT DISTINCT session FROM tool_calls)").run();
  });
  return drop;
}

/** Forget everything recorded. */
export function clearUsage(graph: Graph): number {
  const n = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM tool_calls").get()?.n ?? 0;
  graph.tx(() => {
    graph.stmt("DELETE FROM tool_calls").run();
    graph.stmt("DELETE FROM tool_sessions").run();
  });
  return n;
}

/** CLI runs of one shell share a session, so an agent's `sgx` invocations read as one trace. */
export const cliSession = (env: Record<string, string | undefined> = process.env): string =>
  env.SGX_SESSION || `cli:${typeof process.ppid === "number" ? process.ppid : "0"}`;

/**
 * Long-running or self-referential commands are not usage of the graph: `mcp` is already recorded
 * call by call, `usage` and `improve` read these rows, and the servers would each log a single
 * unbounded run.
 */
// `shim` runs once per shimmed grep or cat and keeps its own log (.sgx/shims.jsonl).
const UNRECORDED = new Set(["mcp", "usage", "improve", "ui", "demo", "watch", "parse", "shim"]);

/**
 * Record one CLI run against the repository's graph, when there is one. A fresh checkout has no
 * `.sgx/graph.db` until the first index, and `sgx index` must not be what creates it here.
 */
export function recordCliRun(root: string, call: CallRecord & { command: string }): void {
  if (UNRECORDED.has(call.command) || !usageEnabled()) return;
  try {
    if (!existsSync(join(root, SGX_DIR, DB_FILE))) return;
    const graph = openGraph(root);
    try {
      // The CLI surface has no `clientInfo`: the agent is named by the environment it left behind.
      const recorder = new UsageRecorder(cliSession(), "cli", detectAgent());
      recorder.resume(graph);
      recorder.record(graph, { ...call, tool: call.command });
    } finally {
      graph.close();
    }
  } catch {
    // Never let telemetry change a command's exit code.
  }
}
