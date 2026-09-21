import type { Graph } from "../db/graph.ts";
import { estimateTokens, fmtInt, fmtTokens, plural } from "../render/tokens.ts";
import type { Outcome, Surface } from "./record.ts";

export interface UsageFilter {
  /** Epoch ms; only calls at or after this are counted. */
  since?: number;
  until?: number;
  session?: string;
  tool?: string;
  surface?: Surface;
  /** The agent that made the call, as `detectAgent`/`clientInfo` named it (docs/usage-breakdown.md). */
  client?: string;
}

/** One recorded call, as the trace shows it. */
export interface TraceRow {
  id: number;
  session: string;
  seq: number;
  ts: number;
  tool: string;
  surface: string;
  client: string;
  args: string;
  ms: number;
  ok: boolean;
  outcome: Outcome;
  error: string;
  outBytes: number;
  outTokens: number;
  savedBytes: number;
  epoch: number;
}

export interface ToolStat {
  tool: string;
  calls: number;
  errors: number;
  /** Calls that ran fine and answered in the negative: drift found, nothing matched. */
  findings: number;
  p50: number;
  p95: number;
  maxMs: number;
  totalMs: number;
  outTokens: number;
  /** This tool's share of every token returned in the window, 0–1. */
  tokenShare: number;
  savedBytes: number;
  lastTs: number;
  /** Calls per bucket, oldest first: the sparkline on the screen. */
  series: number[];
}

export interface SessionStat {
  id: string;
  surface: string;
  client: string;
  clientVersion: string;
  startedTs: number;
  lastTs: number;
  calls: number;
  errors: number;
  findings: number;
  outTokens: number;
  savedBytes: number;
  /** Tools used, most-called first. */
  tools: string[];
}

export interface Bucket {
  ts: number;
  calls: number;
  errors: number;
  findings: number;
  outTokens: number;
}

/** `where` → `show`: what the agent did next, within one session. */
export interface Transition {
  from: string;
  to: string;
  count: number;
}

export interface ArgUse {
  tool: string;
  args: string;
  count: number;
  lastTs: number;
  outTokens: number;
}

export interface ErrorUse {
  tool: string;
  error: string;
  count: number;
  lastTs: number;
  /** Errors only: successful calls of the same tool since this error last happened. */
  okSince?: number;
}

export interface UsageTotals {
  calls: number;
  sessions: number;
  errors: number;
  findings: number;
  tools: number;
  outBytes: number;
  outTokens: number;
  savedBytes: number;
  savedTokens: number;
  totalMs: number;
  p50: number;
  p95: number;
  firstTs: number;
  lastTs: number;
}

export interface UsageSummary {
  window: { since: number; until: number };
  totals: UsageTotals;
  tools: ToolStat[];
  sessions: SessionStat[];
  buckets: { stepMs: number; rows: Bucket[] };
  transitions: Transition[];
  args: ArgUse[];
  errors: ErrorUse[];
  /** Calls a repair answered after the tool failed. */
  recovered: ErrorUse[];
  recent: TraceRow[];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** `90s`, `30m`, `24h`, `7d`, `2w` — the same spellings `--ttl` takes. Returns milliseconds. */
export function parseWindow(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)?$/i.exec(text.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] ?? "h").toLowerCase();
  const scale = unit === "s" ? 1000 : unit === "m" ? MINUTE : unit === "h" ? HOUR : unit === "d" ? DAY : 7 * DAY;
  return Math.round(n * scale);
}

/** Bucket width that keeps a window readable: ~40–120 buckets across it. */
export function bucketStep(spanMs: number): number {
  if (spanMs <= 2 * HOUR) return MINUTE;
  if (spanMs <= 12 * HOUR) return 5 * MINUTE;
  if (spanMs <= 3 * DAY) return HOUR;
  if (spanMs <= 30 * DAY) return 6 * HOUR;
  return DAY;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[i] ?? 0) * 100) / 100;
}

interface ScanRow {
  session: string;
  seq: number;
  ts: number;
  tool: string;
  ms: number;
  ok: number;
  outcome: string;
  out_bytes: number;
  out_tokens: number;
  saved_bytes: number;
}

/** The SQL `WHERE` for a filter, as text plus its bindings. */
function whereOf(f: UsageFilter, alias = ""): { sql: string; args: (string | number)[] } {
  const p = alias ? `${alias}.` : "";
  const parts: string[] = [];
  const args: (string | number)[] = [];
  if (f.since !== undefined) { parts.push(`${p}ts >= ?`); args.push(f.since); }
  if (f.until !== undefined) { parts.push(`${p}ts <= ?`); args.push(f.until); }
  if (f.session) { parts.push(`${p}session = ?`); args.push(f.session); }
  if (f.tool) { parts.push(`${p}tool = ?`); args.push(f.tool); }
  if (f.surface) { parts.push(`${p}surface = ?`); args.push(f.surface); }
  if (f.client) { parts.push(`${p}client = ?`); args.push(f.client); }
  return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", args };
}

const traceRow = (r: Record<string, any>): TraceRow => ({
  id: r.id, session: r.session, seq: r.seq, ts: r.ts, tool: r.tool, surface: r.surface, client: r.client ?? "", args: r.args,
  ms: r.ms, ok: r.ok === 1, outcome: (r.outcome ?? (r.ok === 1 ? "ok" : "error")) as Outcome, error: r.error, outBytes: r.out_bytes, outTokens: r.out_tokens, savedBytes: r.saved_bytes, epoch: r.epoch,
});

/** Recorded calls, newest first. */
export function trace(graph: Graph, f: UsageFilter = {}, limit = 60): TraceRow[] {
  const w = whereOf(f);
  return graph
    .stmt<Record<string, any>, any[]>(`SELECT * FROM tool_calls ${w.sql} ORDER BY ts DESC, id DESC LIMIT ?`)
    .all(...w.args, limit)
    .map(traceRow);
}

/** Every session that has a call inside the window, most recent first. */
export function sessions(graph: Graph, f: UsageFilter = {}, limit = 40): SessionStat[] {
  const w = whereOf(f, "c");
  const rows = graph.stmt<Record<string, any>, any[]>(
    `SELECT s.id, s.surface, s.client, s.client_ver, s.started_ts, max(c.ts) AS last_ts,
            count(*) AS calls, sum(c.outcome = 'error') AS errors, sum(c.outcome = 'finding') AS findings,
            sum(c.out_tokens) AS out_tokens, sum(c.saved_bytes) AS saved_bytes
       FROM tool_calls c JOIN tool_sessions s ON s.id = c.session
       ${w.sql}
      GROUP BY s.id
      ORDER BY last_ts DESC
      LIMIT ?`,
  ).all(...w.args, limit);
  const toolsOf = graph.stmt<{ tool: string }, [string]>(
    "SELECT tool FROM tool_calls WHERE session = ? GROUP BY tool ORDER BY count(*) DESC LIMIT 8",
  );
  return rows.map((r) => ({
    id: r.id, surface: r.surface, client: r.client, clientVersion: r.client_ver,
    startedTs: r.started_ts, lastTs: r.last_ts, calls: r.calls, errors: r.errors ?? 0, findings: r.findings ?? 0,
    outTokens: r.out_tokens ?? 0, savedBytes: r.saved_bytes ?? 0,
    tools: toolsOf.all(r.id).map((t) => t.tool),
  }));
}

/**
 * Everything the recorded calls say about how sgx is being used, over one window
 * (docs/telemetry.md). One scan over the window answers the per-tool, per-bucket and transition
 * questions; the rest are small grouped queries.
 */
export function usageSummary(graph: Graph, f: UsageFilter = {}, opts: { traceLimit?: number; topArgs?: number } = {}): UsageSummary {
  const w = whereOf(f);
  const rows = graph.stmt<ScanRow, any[]>(
    `SELECT session, seq, ts, tool, ms, ok, outcome, out_bytes, out_tokens, saved_bytes FROM tool_calls ${w.sql} ORDER BY session, seq`,
  ).all(...w.args);

  const firstTs = rows.length ? Math.min(...rows.map((r) => r.ts)) : 0;
  const lastTs = rows.length ? Math.max(...rows.map((r) => r.ts)) : 0;
  const since = f.since ?? firstTs;
  const until = f.until ?? lastTs;
  const stepMs = bucketStep(Math.max(MINUTE, until - since));
  const bucketOf = (ts: number) => Math.floor(ts / stepMs) * stepMs;

  const byTool = new Map<string, { stat: ToolStat; times: number[]; series: Map<number, number> }>();
  const buckets = new Map<number, Bucket>();
  const transitions = new Map<string, Transition>();
  const durations: number[] = [];
  const sessionIds = new Set<string>();
  let errors = 0;
  let findings = 0;
  let outBytes = 0;
  let outTokens = 0;
  let savedBytes = 0;
  let totalMs = 0;
  let prev: ScanRow | undefined;

  for (const r of rows) {
    sessionIds.add(r.session);
    durations.push(r.ms);
    totalMs += r.ms;
    outBytes += r.out_bytes;
    outTokens += r.out_tokens;
    savedBytes += r.saved_bytes;
    if (r.outcome === "error") errors++;
    else if (r.outcome === "finding") findings++;

    let t = byTool.get(r.tool);
    if (!t) {
      t = { stat: { tool: r.tool, calls: 0, errors: 0, findings: 0, p50: 0, p95: 0, maxMs: 0, totalMs: 0, outTokens: 0, tokenShare: 0, savedBytes: 0, lastTs: 0, series: [] }, times: [], series: new Map() };
      byTool.set(r.tool, t);
    }
    t.stat.calls++;
    if (r.outcome === "error") t.stat.errors++;
    else if (r.outcome === "finding") t.stat.findings++;
    t.stat.totalMs += r.ms;
    t.stat.maxMs = Math.max(t.stat.maxMs, r.ms);
    t.stat.outTokens += r.out_tokens;
    t.stat.savedBytes += r.saved_bytes;
    t.stat.lastTs = Math.max(t.stat.lastTs, r.ts);
    t.times.push(r.ms);

    const b = bucketOf(r.ts);
    const bucket = buckets.get(b) ?? { ts: b, calls: 0, errors: 0, findings: 0, outTokens: 0 };
    bucket.calls++;
    bucket.outTokens += r.out_tokens;
    if (r.outcome === "error") bucket.errors++;
    else if (r.outcome === "finding") bucket.findings++;
    buckets.set(b, bucket);
    t.series.set(b, (t.series.get(b) ?? 0) + 1);

    // Consecutive calls in one session are the shape of use worth reading; across sessions they are not.
    if (prev && prev.session === r.session && prev.seq + 1 === r.seq) {
      const key = `${prev.tool}\u0000${r.tool}`;
      const edge = transitions.get(key) ?? { from: prev.tool, to: r.tool, count: 0 };
      edge.count++;
      transitions.set(key, edge);
    }
    prev = r;
  }

  const bucketRows: Bucket[] = [];
  if (rows.length > 0) {
    for (let ts = bucketOf(since); ts <= bucketOf(until); ts += stepMs) bucketRows.push(buckets.get(ts) ?? { ts, calls: 0, errors: 0, findings: 0, outTokens: 0 });
  }
  const tools = [...byTool.values()].map(({ stat, times, series }) => {
    const sorted = [...times].sort((a, b) => a - b);
    return {
      ...stat,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      tokenShare: outTokens > 0 ? stat.outTokens / outTokens : 0,
      series: bucketRows.map((b) => series.get(b.ts) ?? 0),
    };
  }).sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  const sortedAll = [...durations].sort((a, b) => a - b);

  const topArgs = opts.topArgs ?? 12;
  const argRows = graph.stmt<Record<string, any>, any[]>(
    `SELECT tool, args, count(*) AS count, max(ts) AS last_ts, sum(out_tokens) AS out_tokens FROM tool_calls ${w.sql ? `${w.sql} AND` : "WHERE"} args != ''
      GROUP BY tool, args ORDER BY count DESC, last_ts DESC LIMIT ?`,
  ).all(...w.args, topArgs);
  // Auto mode's repairs (docs/routing.md): a call that failed and was answered anyway. Counted
  // apart from errors, because an agent that got an answer did not learn to distrust the tool.
  const recoveredRows = graph.stmt<Record<string, any>, any[]>(
    `SELECT tool, error, count(*) AS count, max(ts) AS last_ts FROM tool_calls ${w.sql ? `${w.sql} AND` : "WHERE"} outcome = 'recovered'
      GROUP BY tool, error ORDER BY count DESC, last_ts DESC LIMIT 10`,
  ).all(...w.args);
  // `ok_since`: the tool's successful calls after the error last happened. An error that many clean
  // calls have followed was fixed, or stopped being made; it is history, not something to warn about.
  const errorRows = graph.stmt<Record<string, any>, any[]>(
    `SELECT e.*, (SELECT count(*) FROM tool_calls o WHERE o.tool = e.tool AND o.ts > e.last_ts AND o.outcome = 'ok') AS ok_since
      FROM (SELECT tool, error, count(*) AS count, max(ts) AS last_ts FROM tool_calls ${w.sql ? `${w.sql} AND` : "WHERE"} outcome = 'error'
      GROUP BY tool, error ORDER BY count DESC, last_ts DESC LIMIT 10) e`,
  ).all(...w.args);

  return {
    window: { since, until },
    totals: {
      calls: rows.length, sessions: sessionIds.size, errors, findings, tools: byTool.size,
      outBytes, outTokens, savedBytes, savedTokens: estimateTokens("x".repeat(savedBytes)),
      totalMs: Math.round(totalMs), p50: percentile(sortedAll, 50), p95: percentile(sortedAll, 95),
      firstTs, lastTs,
    },
    tools,
    sessions: sessions(graph, f),
    buckets: { stepMs, rows: bucketRows },
    transitions: [...transitions.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from)).slice(0, 15),
    args: argRows.map((r) => ({ tool: r.tool, args: r.args, count: r.count, lastTs: r.last_ts, outTokens: r.out_tokens ?? 0 })),
    errors: errorRows.map((r) => ({ tool: r.tool, error: r.error, count: r.count, lastTs: r.last_ts, okSince: r.ok_since ?? 0 })),
    recovered: recoveredRows.map((r) => ({ tool: r.tool, error: r.error, count: r.count, lastTs: r.last_ts })),
    recent: trace(graph, f, opts.traceLimit ?? 12),
  };
}


/** What `--by` can group calls by. `repo` and `project` are answered by the federated path. */
export type GroupBy = "tool" | "agent" | "surface" | "session" | "repo" | "project";

/** Dimensions one repository's rows can answer; `repo` and `project` need a scope. */
export type LocalGroup = "tool" | "agent" | "surface" | "session";

export function isLocalGroup(by: GroupBy): by is LocalGroup {
  return by === "tool" || by === "agent" || by === "surface" || by === "session";
}

/** One row of a `--by` breakdown: the same numbers whatever the dimension is. */
export interface GroupStat {
  key: string;
  calls: number;
  errors: number;
  findings: number;
  outTokens: number;
  savedBytes: number;
  totalMs: number;
  p50: number;
  p95: number;
  lastTs: number;
  /** Most-called first, for the last column. */
  tools: string[];
}

export interface GroupAgg {
  key: string;
  calls: number;
  errors: number;
  findings: number;
  outTokens: number;
  savedBytes: number;
  totalMs: number;
  lastTs: number;
  times: number[];
  tools: Map<string, number>;
}

const emptyAgg = (key: string): GroupAgg => ({ key, calls: 0, errors: 0, findings: 0, outTokens: 0, savedBytes: 0, totalMs: 0, lastTs: 0, times: [], tools: new Map() });

/** The column a dimension groups on; `agent` is the recorded client, empty meaning "never said". */
const COLUMN: Record<LocalGroup, string> = { tool: "tool", agent: "client", surface: "surface", session: "session" };

/**
 * Accumulate one repository's calls into `into`, keyed by `by`. Aggregates merge, which is what
 * lets the federated path sum the same agent across repositories (docs/usage-breakdown.md).
 */
export function accumulate(graph: Graph, f: UsageFilter, by: LocalGroup, into: Map<string, GroupAgg> = new Map(), keyOf?: (row: Record<string, any>) => string): Map<string, GroupAgg> {
  const w = whereOf(f);
  const rows = graph.stmt<Record<string, any>, any[]>(
    `SELECT tool, client, surface, session, ts, ms, outcome, out_tokens, saved_bytes FROM tool_calls ${w.sql}`,
  ).all(...w.args);
  for (const r of rows) {
    const key = keyOf ? keyOf(r) : String(r[COLUMN[by]] ?? "") || (by === "agent" ? "unknown" : "—");
    const a = into.get(key) ?? emptyAgg(key);
    a.calls++;
    a.times.push(r.ms);
    a.totalMs += r.ms;
    a.outTokens += r.out_tokens ?? 0;
    a.savedBytes += r.saved_bytes ?? 0;
    if (r.outcome === "error") a.errors++;
    else if (r.outcome === "finding") a.findings++;
    if (r.ts > a.lastTs) a.lastTs = r.ts;
    a.tools.set(r.tool, (a.tools.get(r.tool) ?? 0) + 1);
    into.set(key, a);
  }
  return into;
}

/** Aggregates as rows, busiest first. */
export function finishGroups(aggs: Iterable<GroupAgg>): GroupStat[] {
  return [...aggs]
    .map((a) => {
      const sorted = [...a.times].sort((x, y) => x - y);
      return {
        key: a.key, calls: a.calls, errors: a.errors, findings: a.findings, outTokens: a.outTokens,
        savedBytes: a.savedBytes, totalMs: Math.round(a.totalMs), p50: percentile(sorted, 50), p95: percentile(sorted, 95),
        lastTs: a.lastTs,
        tools: [...a.tools.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, 5).map(([t]) => t),
      };
    })
    .sort((a, b) => b.calls - a.calls || a.key.localeCompare(b.key));
}

/** `sgx usage --by tool|agent|surface|session` for one repository. */
export function usageBy(graph: Graph, f: UsageFilter, by: LocalGroup): GroupStat[] {
  return finishGroups(accumulate(graph, f, by).values());
}

const ms = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}s` : `${Math.round(n)}ms`);

/** `2m ago`, `3h ago`, `4d ago`; empty for never. */
export function ago(ts: number, now = Date.now()): string {
  if (!ts) return "never";
  const d = Math.max(0, now - ts);
  if (d < MINUTE) return `${Math.round(d / 1000)}s ago`;
  if (d < HOUR) return `${Math.round(d / MINUTE)}m ago`;
  if (d < DAY) return `${Math.round(d / HOUR)}h ago`;
  return `${Math.round(d / DAY)}d ago`;
}

const pad = (text: string, width: number): string => text.padEnd(width);

function table(header: string[], rows: string[][], right: Set<number> = new Set()): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) => cells.map((c, i) => (right.has(i) ? (c ?? "").padStart(widths[i]!) : pad(c ?? "", widths[i]!))).join("  ").trimEnd();
  return [line(header), ...rows.map(line)];
}

/** The summary as the CLI prints it. */
export function renderUsage(s: UsageSummary, now = Date.now()): string {
  const t = s.totals;
  if (t.calls === 0) return "no tool calls recorded yet · run an agent against this repository, or `sgx mcp`";
  const errRate = t.calls ? (100 * t.errors) / t.calls : 0;
  // A finding is `check` reporting drift or `where` matching nothing: it is not a failure, so it is
  // counted beside the error rate rather than inside it (docs/telemetry.md).
  const findings = t.findings ? ` · ${fmtInt(t.findings)} finding${t.findings === 1 ? "" : "s"}` : "";
  const out: string[] = [
    `sgx usage · ${plural(t.calls, "call")} · ${plural(t.sessions, "session")} · ${ago(t.firstTs, now)} → ${ago(t.lastTs, now)}`,
    `~${fmtInt(t.outTokens)} tok returned · ${fmtTokens(t.savedTokens)} tok saved by the ledger · ${errRate.toFixed(1)}% errors${findings} · p50 ${ms(t.p50)} · p95 ${ms(t.p95)}`,
    "",
    ...table(
      ["tool", "calls", "err", "find", "p50", "p95", "tok", "share", "saved", "last"],
      s.tools.map((x) => [
        x.tool, String(x.calls), x.errors ? String(x.errors) : "—", x.findings ? String(x.findings) : "—",
        ms(x.p50), ms(x.p95), fmtTokens(x.outTokens), `${Math.round(100 * x.tokenShare)}%`,
        x.savedBytes ? fmtTokens(estimateTokens("x".repeat(x.savedBytes))) : "—", ago(x.lastTs, now),
      ]),
      new Set([1, 2, 3, 4, 5, 6, 7, 8]),
    ),
  ];
  if (s.transitions.length) {
    out.push("", "what follows what:", ...s.transitions.slice(0, 8).map((x) => `  ${x.from} → ${x.to}  ×${x.count}`));
  }
  if (s.args.length) {
    out.push("", "most repeated arguments:", ...s.args.slice(0, 8).map((a) => `  ${a.count}× ${a.tool} ${a.args}`));
  }
  if (s.errors.length) {
    out.push("", "errors:", ...s.errors.slice(0, 5).map((e) => `  ${e.count}× ${e.tool}: ${e.error || "no reason recorded"}`));
  }
  if (s.sessions.length) {
    out.push(
      "",
      "sessions:",
      ...table(
        ["session", "client", "calls", "err", "find", "tok", "last", "tools"],
        s.sessions.slice(0, 8).map((x) => [
          x.id.slice(0, 8), `${x.surface}${x.client ? `/${x.client}` : ""}`, String(x.calls),
          x.errors ? String(x.errors) : "—", x.findings ? String(x.findings) : "—",
          fmtTokens(x.outTokens), ago(x.lastTs, now), x.tools.slice(0, 5).join(" "),
        ]),
        new Set([2, 3, 4, 5]),
      ).map((l) => `  ${l}`),
    );
  }
  return out.join("\n");
}

/** A `--by` breakdown as the CLI prints it. */
export function renderGroups(by: GroupBy, rows: GroupStat[], now = Date.now()): string {
  if (rows.length === 0) return `no tool calls recorded in this window`;
  const calls = rows.reduce((n, r) => n + r.calls, 0);
  return [
    `sgx usage by ${by} · ${plural(calls, "call")} · ${plural(rows.length, by)}`,
    "",
    ...table(
      [by, "calls", "err", "find", "p50", "p95", "tok", "share", "saved", "last", "tools"],
      rows.map((r) => [
        r.key, String(r.calls), r.errors ? String(r.errors) : "—", r.findings ? String(r.findings) : "—",
        ms(r.p50), ms(r.p95), fmtTokens(r.outTokens), `${calls ? Math.round((100 * r.calls) / calls) : 0}%`,
        r.savedBytes ? fmtTokens(estimateTokens("x".repeat(r.savedBytes))) : "—", ago(r.lastTs, now), r.tools.join(" "),
      ]),
      new Set([1, 2, 3, 4, 5, 6, 7, 8]),
    ),
  ].join("\n");
}

/** One line per call, newest first. */
export function renderTrace(rows: TraceRow[], now = Date.now()): string {
  if (rows.length === 0) return "no tool calls recorded in this window";
  return table(
    ["when", "session", "#", "tool", "ms", "tok", "args"],
    rows.map((r) => [
      ago(r.ts, now), r.session.slice(0, 8), String(r.seq),
      `${r.outcome === "error" ? "!" : r.outcome === "finding" ? "~" : ""}${r.tool}`,
      ms(r.ms), fmtTokens(r.outTokens), r.outcome === "ok" ? r.args : `${r.args} → ${r.error}`,
    ]),
    new Set([2, 4, 5]),
  ).join("\n");
}

/** One line per session. */
export function renderSessions(rows: SessionStat[], now = Date.now()): string {
  if (rows.length === 0) return "no sessions recorded";
  return table(
    ["session", "surface", "client", "calls", "err", "tok", "started", "last", "tools"],
    rows.map((s) => [
      s.id.slice(0, 8), s.surface, `${s.client}${s.clientVersion ? ` ${s.clientVersion}` : ""}`.trim() || "—",
      String(s.calls), String(s.errors), fmtTokens(s.outTokens), ago(s.startedTs, now), ago(s.lastTs, now), s.tools.join(" "),
    ]),
    new Set([3, 4, 5]),
  ).join("\n");
}
