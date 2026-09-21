/**
 * Each attempt's live stream: `.sgx/harness/<run>/live/<task>-<attempt>.jsonl`.
 *
 * One JSON object per line, `{t, kind, text?, tool?, args?, data?}` (docs/ui-runs.md). The engine
 * writes it as the attempt goes; `sgx ui` tails it. Writing is best effort: a stream that cannot be
 * written never stops a task.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { JSONValue } from "jevlang";

export const RUN_DIR = ".sgx/harness";

/** Run ids, task ids and stream names are single path segments of these characters. */
export const SAFE_NAME = /^[\w.-]+$/;
export const safeName = (s: string): boolean => SAFE_NAME.test(s) && s !== "." && s !== "..";

export type LiveKind = "attempt" | "stage" | "event" | "work" | "result" | "tool" | "check" | "end";

export interface LiveEvent {
  t: number;
  kind: LiveKind;
  text?: string;
  tool?: string;
  args?: JSONValue;
  data?: JSONValue;
}

export interface StreamInfo {
  /** `<task>-<attempt>`, the file name without `.jsonl`. */
  name: string;
  task: string;
  attempt: number;
  bytes: number;
  updated: number;
}

export const liveDir = (root: string, runId: string): string => join(root, RUN_DIR, runId, "live");

/** A task id may hold characters a file name should not; the stream name keeps only safe ones. */
export const streamName = (task: string, attempt: number): string => `${task.replace(/[^\w.-]/g, "_")}-${attempt}`;

export function appendLive(root: string, runId: string, task: string, attempt: number, event: Omit<LiveEvent, "t"> & { t?: number }): void {
  try {
    const dir = liveDir(root, runId);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `${streamName(task, attempt)}.jsonl`), `${JSON.stringify({ t: Date.now(), ...event })}\n`);
  } catch {
    // A stream is for watching; the task does not depend on it.
  }
}

/** Every stream of a run, newest first. */
export function listStreams(root: string, runId: string): StreamInfo[] {
  const dir = liveDir(root, runId);
  if (!existsSync(dir)) return [];
  const out: StreamInfo[] = [];
  for (const file of readdirSync(dir)) {
    const m = /^(.+)-(\d+)\.jsonl$/.exec(file);
    if (!m) continue;
    try {
      const st = statSync(join(dir, file));
      out.push({ name: file.slice(0, -".jsonl".length), task: m[1]!, attempt: Number(m[2]), bytes: st.size, updated: st.mtimeMs });
    } catch {}
  }
  return out.sort((a, b) => b.updated - a.updated);
}

/** The last `limit` events of one stream; a truncated line is skipped, not an error. */
export function readLive(root: string, runId: string, stream: string, limit = 500): LiveEvent[] | null {
  if (!safeName(runId) || !safeName(stream)) return null;
  const file = join(liveDir(root, runId), `${stream}.jsonl`);
  if (!existsSync(file)) return null;
  const out: LiveEvent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as LiveEvent);
    } catch {}
  }
  return out.slice(-limit);
}
