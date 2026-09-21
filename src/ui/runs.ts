/**
 * The harness dashboard's server side (docs/ui-runs.md): everything `/api/runs*` answers, read from
 * `.sgx/harness/<run>/` on disk, and a poller that turns file changes into `run` events.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Subprocess } from "bun";
import type { Graph } from "../db/graph.ts";
import { git } from "../git/git.ts";
import { capture, readShots, type Shot } from "../harness/capture.ts";
import { loadConfig } from "../harness/config.ts";
import { listStreams, readLive, RUN_DIR, safeName, type LiveEvent, type StreamInfo } from "../harness/live.ts";
import { appendInbox, readInbox, type InboxEntry } from "../harness/owner.ts";
import { readState, type RunState } from "../harness/run.ts";
import type { PreviewConfig, TaskRun } from "../harness/types.ts";
import { trace } from "../telemetry/usage.ts";
import { ApiError } from "./api.ts";

export interface RunSummary {
  runId: string;
  brief: string;
  branch: string | null;
  created: number;
  updated: number;
  done: boolean;
  /** False for a run that has a log but has not written `state.json` yet (still planning). */
  hasState: boolean;
  tasks: number;
  counts: Partial<Record<TaskRun["status"], number>>;
  open: number;
  streams: number;
  commits: number;
}

export interface LogLine {
  ts: number;
  event: string;
  [key: string]: unknown;
}

export interface Preview {
  kind: "url" | "port" | "command" | "static" | "none";
  /** What the iframe loads; null when nothing is configured or the command has not printed one. */
  url: string | null;
  note: string;
  command?: string;
  running?: boolean;
}

export interface RunDetail {
  summary: RunSummary;
  state: RunState | null;
  log: LogLine[];
  inbox: InboxEntry[];
  streams: StreamInfo[];
  shots: Shot[];
  preview: Preview;
}

export interface CallRow {
  t: number;
  source: "telemetry" | "stream";
  task: string | null;
  attempt: number | null;
  /** The tool name for a telemetry call, the event kind for a stream event. */
  name: string;
  text: string;
  ms: number | null;
  ok: boolean | null;
}

const runsRoot = (root: string): string => join(root, RUN_DIR);

function dirOf(root: string, runId: string): string {
  if (!safeName(runId)) throw new ApiError(400, "not a run id");
  const dir = join(runsRoot(root), runId);
  if (!existsSync(dir)) throw new ApiError(404, `no run '${runId}'`);
  return dir;
}

function mtime(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function readLines<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const out: T[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {}
  }
  return out;
}

export function summarize(root: string, runId: string): RunSummary {
  const dir = join(runsRoot(root), runId);
  const state = readState(root, runId);
  const counts: RunSummary["counts"] = {};
  for (const r of Object.values(state?.runs ?? {})) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const inbox = readInbox(root, runId);
  const logFile = join(dir, "log.jsonl");
  const first = state ? null : readLines<LogLine>(logFile)[0];
  const touched = Math.max(mtime(logFile), mtime(join(dir, "state.json")), mtime(join(dir, "inbox.jsonl")));
  return {
    runId,
    brief: state?.brief ?? "",
    branch: state?.branch ?? null,
    created: state?.created ?? first?.ts ?? touched,
    updated: Math.max(state?.updated ?? 0, touched),
    done: state?.done ?? false,
    hasState: state !== null,
    tasks: state?.tasks.length ?? 0,
    counts,
    open: inbox.filter((e) => e.status === "open").length,
    streams: listStreams(root, runId).length,
    commits: state?.commits.length ?? 0,
  };
}

/** Every run on disk, newest first — including ones still planning, which have only a log. */
export function listRunSummaries(root: string): RunSummary[] {
  const base = runsRoot(root);
  if (!existsSync(base)) return [];
  const out: RunSummary[] = [];
  for (const name of readdirSync(base)) {
    if (!safeName(name)) continue;
    const dir = join(base, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!existsSync(join(dir, "state.json")) && !existsSync(join(dir, "log.jsonl"))) continue;
    out.push(summarize(root, name));
  }
  return out.sort((a, b) => b.updated - a.updated);
}

export function runDetail(root: string, runId: string, opts: { log?: number; preview?: Preview } = {}): RunDetail {
  const dir = dirOf(root, runId);
  return {
    summary: summarize(root, runId),
    state: readState(root, runId),
    log: readLines<LogLine>(join(dir, "log.jsonl")).slice(-(opts.log ?? 200)),
    inbox: readInbox(root, runId),
    streams: listStreams(root, runId),
    shots: readShots(join(dir, "shots")).slice(-24),
    preview: opts.preview ?? resolvePreview(root, ""),
  };
}

export function liveStream(root: string, runId: string, stream: string, limit = 500): { stream: string; events: LiveEvent[] } {
  dirOf(root, runId);
  if (!safeName(stream)) throw new ApiError(400, "not a stream name");
  const events = readLive(root, runId, stream, limit);
  if (!events) throw new ApiError(404, `no stream '${stream}' in ${runId}`);
  return { stream, events };
}

/** Answer an open question, exactly as `sgx build answer` does; the next `--resume` carries it. */
export function answerInbox(root: string, runId: string, body: unknown): InboxEntry {
  dirOf(root, runId);
  const b = body as { id?: unknown; answer?: unknown } | null;
  if (!b || typeof b.id !== "string" || typeof b.answer !== "string" || !b.answer.trim()) throw new ApiError(400, "needs { id, answer }");
  const entry = readInbox(root, runId).find((e) => e.id === b.id);
  if (!entry) throw new ApiError(404, `${runId} has no question '${b.id}'`);
  if (entry.status !== "open") throw new ApiError(409, `'${b.id}' is already ${entry.status}`);
  return appendInbox(root, runId, { ...entry, status: "answered", answer: b.answer.trim(), reason: "answered in sgx ui" });
}

const PATCH_LIMIT = 400_000;

/** A run commit, straight from git: run branches are often not in the mined history. */
export async function runCommit(root: string, runId: string, sha: string): Promise<{ sha: string; stat: string; patch: string; truncated: boolean }> {
  dirOf(root, runId);
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) throw new ApiError(400, "not a commit sha");
  const shown = await git(root, ["show", "--no-color", "--stat", "--patch", "--format=%H%n%an <%ae>%n%ad%n%n%B", sha]);
  if (shown.code !== 0) throw new ApiError(404, `no commit ${sha}`);
  const text = shown.stdout;
  const split = text.indexOf("\ndiff --git ");
  const stat = split < 0 ? text : text.slice(0, split);
  const patch = split < 0 ? "" : text.slice(split + 1);
  return { sha, stat: stat.trim(), patch: patch.slice(0, PATCH_LIMIT), truncated: patch.length > PATCH_LIMIT };
}

/**
 * Telemetry calls made while the run was going, beside every worker-stream event. A call belongs to
 * a task when it falls inside one of that task's attempt spans.
 */
export function runCalls(graph: Graph, root: string, runId: string, task?: string): CallRow[] {
  dirOf(root, runId);
  const s = summarize(root, runId);
  const rows: CallRow[] = [];
  const spans: { task: string; attempt: number; from: number; to: number }[] = [];
  for (const stream of listStreams(root, runId)) {
    const events = readLive(root, runId, stream.name, 5000) ?? [];
    if (events.length === 0) continue;
    spans.push({ task: stream.task, attempt: stream.attempt, from: events[0]!.t, to: events.at(-1)!.t });
    for (const e of events) {
      rows.push({
        t: e.t,
        source: "stream",
        task: stream.task,
        attempt: stream.attempt,
        name: e.kind === "tool" ? (e.tool ?? "tool") : e.kind,
        text: e.kind === "tool" ? JSON.stringify(e.args ?? {}) : (e.text ?? ""),
        ms: typeof (e.data as { ms?: unknown } | undefined)?.ms === "number" ? ((e.data as { ms: number }).ms) : null,
        ok: typeof (e.data as { passed?: unknown } | undefined)?.passed === "boolean" ? (e.data as { passed: boolean }).passed : null,
      });
    }
  }
  try {
    for (const c of trace(graph, { since: s.created - 5_000, until: s.updated + 60_000 }, 2000)) {
      const span = spans.find((sp) => c.ts >= sp.from && c.ts <= sp.to);
      rows.push({ t: c.ts, source: "telemetry", task: span?.task ?? null, attempt: span?.attempt ?? null, name: c.tool, text: c.args, ms: c.ms, ok: c.ok });
    }
  } catch {
    // No telemetry table is an empty timeline, not a broken page.
  }
  return rows.filter((r) => !task || r.task === task).sort((a, b) => a.t - b.t);
}

// ---------- preview ----------

const STATIC_DIRS = ["dist", "build", "out"];

function previewConfig(root: string): PreviewConfig {
  try {
    return loadConfig(root).preview ?? {};
  } catch {
    return {};
  }
}

/** The static build directory a preview serves, or null. */
export function staticDir(root: string): string | null {
  const cfg = previewConfig(root);
  const candidates = cfg.dir ? [cfg.dir] : STATIC_DIRS;
  for (const c of candidates) {
    const dir = resolve(root, c);
    if (existsSync(join(dir, "index.html"))) return dir;
  }
  return null;
}

interface Started {
  proc: Subprocess;
  url: string | null;
  command: string;
}
const started = new Map<string, Started>();

const URL_IN_OUTPUT = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d+)[^\s'"]*/;

export function resolvePreview(root: string, slug: string): Preview {
  const cfg = previewConfig(root);
  if (cfg.url) return { kind: "url", url: cfg.url, note: "preview.url" };
  if (cfg.port) return { kind: "port", url: `http://127.0.0.1:${cfg.port}/`, note: `preview.port ${cfg.port}` };
  if (cfg.command) {
    const s = started.get(root);
    return { kind: "command", url: s?.url ?? null, command: cfg.command, running: s !== undefined, note: s ? (s.url ? `started: ${cfg.command}` : `starting: ${cfg.command}`) : `not started: ${cfg.command}` };
  }
  const dir = staticDir(root);
  if (dir) return { kind: "static", url: `/preview/${encodeURIComponent(slug)}/`, note: `static build in ${dir.slice(root.length + 1) || "."}` };
  return { kind: "none", url: null, note: 'Nothing to preview. Set "preview" in .sgx/harness.json: {"url"}, {"port"}, {"command"} or {"dir"}.' };
}

/** Start `preview.command` once per repository and read its URL off its output. */
export async function startPreview(root: string, slug: string, waitMs = 15_000): Promise<Preview> {
  const cfg = previewConfig(root);
  if (!cfg.command) return resolvePreview(root, slug);
  let s = started.get(root);
  if (!s) {
    const proc = Bun.spawn(["sh", "-c", cfg.command], { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env, FORCE_COLOR: "0" } });
    const entry: Started = { proc, url: null, command: cfg.command };
    started.set(root, entry);
    s = entry;
    const scan = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) {
        if (entry.url) continue;
        const m = URL_IN_OUTPUT.exec(decoder.decode(chunk).replace(/\x1b\[[0-9;]*m/g, ""));
        if (m) entry.url = m[0].replace("0.0.0.0", "127.0.0.1");
      }
    };
    void scan(proc.stdout as ReadableStream<Uint8Array>).catch(() => {});
    void scan(proc.stderr as ReadableStream<Uint8Array>).catch(() => {});
    void proc.exited.then(() => {
      if (started.get(root) === entry) started.delete(root);
    });
  }
  const deadline = Date.now() + waitMs;
  while (!s.url && Date.now() < deadline && started.get(root) === s) await Bun.sleep(100);
  return resolvePreview(root, slug);
}

export function stopPreviews(): void {
  for (const s of started.values()) s.proc.kill();
  started.clear();
}

/** A file under the static preview directory; null for anything outside it or missing. */
export function previewFile(root: string, rest: string): string | null {
  const dir = staticDir(root);
  if (!dir) return null;
  let path: string;
  try {
    path = resolve(dir, decodeURIComponent(rest).replace(/^\/+/, ""));
  } catch {
    return null;
  }
  if (path !== dir && !path.startsWith(dir + sep)) return null;
  if (existsSync(path) && statSync(path).isFile()) return path;
  // A single-page app routes on the client: an unknown path without an extension is its index.
  if (!/\.[a-z0-9]+$/i.test(path)) return join(dir, "index.html");
  return null;
}

export async function captureRun(root: string, runId: string, url: string): Promise<{ shots: Shot[] } | { skipped: string }> {
  const dir = dirOf(root, runId);
  if (!/^https?:\/\//.test(url)) throw new ApiError(400, "needs an absolute http(s) url to capture");
  return capture({ url, outDir: join(dir, "shots"), root });
}

export function shotFile(root: string, runId: string, file: string): string {
  const dir = dirOf(root, runId);
  if (!safeName(file) || !file.endsWith(".png")) throw new ApiError(400, "not a screenshot");
  const path = join(dir, "shots", file);
  if (!existsSync(path)) throw new ApiError(404, "no such screenshot");
  return path;
}

// ---------- the poller ----------

export interface RunEvent {
  runId: string;
  what: "state" | "log" | "inbox" | "live" | "shots";
}

/**
 * Stat-only polling of every run's files. It runs only while someone is listening, so an idle
 * server does no work; the first tick records a baseline and emits nothing.
 */
export class RunPoller {
  private seen = new Map<string, string>();
  private listeners = new Set<(e: RunEvent) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private primed = false;

  constructor(
    private root: string,
    private intervalMs = 1000,
  ) {}

  subscribe(fn: (e: RunEvent) => void): () => void {
    this.listeners.add(fn);
    if (!this.timer) {
      this.primed = false;
      this.tick();
      this.timer = setInterval(() => this.tick(), this.intervalMs);
    }
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.listeners.clear();
  }

  /** One scan. Public so a test can drive it without waiting on the clock. */
  tick(): RunEvent[] {
    const base = runsRoot(this.root);
    const events: RunEvent[] = [];
    const next = new Map<string, string>();
    if (existsSync(base)) {
      for (const runId of readdirSync(base)) {
        if (!safeName(runId)) continue;
        const dir = join(base, runId);
        const files: [string, RunEvent["what"]][] = [
          [join(dir, "state.json"), "state"],
          [join(dir, "log.jsonl"), "log"],
          [join(dir, "inbox.jsonl"), "inbox"],
          [join(dir, "shots", "index.jsonl"), "shots"],
        ];
        try {
          if (existsSync(join(dir, "live"))) for (const f of readdirSync(join(dir, "live"))) files.push([join(dir, "live", f), "live"]);
        } catch {}
        const changed = new Set<RunEvent["what"]>();
        for (const [file, what] of files) {
          let sig: string;
          try {
            const st = statSync(file);
            sig = `${st.mtimeMs}:${st.size}`;
          } catch {
            continue;
          }
          next.set(file, sig);
          if (this.seen.get(file) !== sig) changed.add(what);
        }
        for (const what of changed) events.push({ runId, what });
      }
    }
    this.seen = next;
    if (!this.primed) {
      this.primed = true;
      return [];
    }
    for (const e of events) for (const fn of this.listeners) fn(e);
    return events;
  }
}
