import type { Graph } from "../db/graph.ts";
import { plural } from "../render/tokens.ts";

/** One symbol change committed in an epoch (docs/spec.md §1 `changes`, §7). */
export interface ChangeRow {
  epoch: number;
  handle: string;
  path: string;
  kind: "added" | "removed" | "body" | "signature" | "moved";
  detail: string;
  /** Qualified name and start line from the current symbol; absent for removed symbols. */
  qualname: string;
  line: number | null;
}

/** What subscribers receive after each committed epoch. */
export interface ChangeEvent {
  epoch: number;
  /** Files added, updated or removed in the epoch. */
  changed: number;
  changes: ChangeRow[];
  omitted?: number;
}

/** In-process publish/subscribe for epoch events: the UI's SSE stream and the MCP session cursor read it. */
export class ChangeFeed {
  private subscribers = new Set<(event: ChangeEvent) => void>();

  /** Returns the unsubscribe function. */
  subscribe(fn: (event: ChangeEvent) => void): () => void {
    this.subscribers.add(fn);
    return () => void this.subscribers.delete(fn);
  }

  get size(): number {
    return this.subscribers.size;
  }

  publish(event: ChangeEvent): void {
    for (const fn of [...this.subscribers]) {
      try {
        fn(event);
      } catch (err) {
        console.error("sgx: change subscriber failed:", err);
      }
    }
  }
}

interface Row {
  epoch: number;
  handle: string;
  path: string;
  kind: ChangeRow["kind"];
  detail: string;
  qualname: string | null;
  line: number | null;
}

/**
 * Feed rows with epoch > `since` (all rows when omitted), oldest epoch first, then by path and line.
 * `limit` keeps the newest rows. One query, symbols joined by handle.
 */
export function changesSince(graph: Graph, since = 0, limit = 500): ChangeRow[] {
  const rows = graph
    .stmt<Row, [number, number]>(
      `SELECT c.epoch, c.handle, c.path, c.kind, c.detail, s.qualname, s.start_line AS line
       FROM changes c LEFT JOIN symbols s ON s.handle = c.handle
       WHERE c.epoch > ? ORDER BY c.epoch DESC, c.path DESC, s.start_line DESC, c.id DESC LIMIT ?`,
    )
    .all(since, limit);
  return rows.reverse().map((r) => ({ epoch: r.epoch, handle: r.handle, path: r.path, kind: r.kind, detail: r.detail, qualname: r.qualname ?? "", line: r.line }));
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** `M sig @k3f9a login(user) → login(user, opts?)  src/auth/login.ts:12` (docs/spec.md §7). */
export function renderChange(c: ChangeRow): string {
  const at = c.line === null ? c.path : `${c.path}:${c.line}`;
  const name = c.qualname || c.detail;
  switch (c.kind) {
    case "added":
      return `A     ${c.handle} ${oneLine(c.detail || name)}  ${at}`;
    case "removed":
      return `D     ${c.handle} ${oneLine(c.detail)}  ${c.path}`;
    case "body":
      return `M body ${c.handle} ${name}  ${at}`;
    case "signature":
      return `M sig  ${c.handle} ${oneLine(c.detail)}  ${at}`;
    case "moved":
      return `R     ${c.handle} ${name} ← ${oneLine(c.detail)}  ${at}`;
  }
}

/** Header plus one line per change; epochs get a subheading when the result spans several. */
export function renderChanges(rows: ChangeRow[], since: number, epoch: number): string {
  if (rows.length === 0) {
    // An epoch past the graph's usually means a cursor from another checkout or a rebuilt index.
    const ahead = since > epoch ? ` (epoch ${since} is ahead of the graph — rerun with --since 0 for the full feed)` : "";
    return `no changes since epoch ${since} · epoch ${epoch}${ahead}`;
  }
  const files = new Set(rows.map((r) => r.path)).size;
  const epochs = new Set(rows.map((r) => r.epoch));
  const lines = [`changes since epoch ${since} · ${plural(rows.length, "symbol change")} in ${plural(files, "file")} · epoch ${epoch}`];
  let last = -1;
  for (const r of rows) {
    if (epochs.size > 1 && r.epoch !== last) lines.push(`epoch ${r.epoch}`);
    last = r.epoch;
    lines.push(renderChange(r));
  }
  return lines.join("\n");
}

/** A per-session cursor over the feed (the MCP `changes` tool): each poll returns what is new and advances. */
export class ChangeCursor {
  private since: number;
  constructor(private graph: Graph, since: number = graph.epoch()) {
    this.since = since;
  }

  get position(): number {
    return this.since;
  }

  /** `omitted` counts the oldest changes left out of `rows` when a burst exceeds `limit`. */
  poll(limit = 500): { since: number; epoch: number; rows: ChangeRow[]; omitted: number; text: string } {
    const since = this.since;
    const epoch = this.graph.epoch();
    const batch = changeBatch(this.graph, since, limit);
    this.since = epoch;
    return batch;

  }
}

/** Shared bounded feed with an explicit omission count for every adapter. */
export function changeBatch(graph: Graph, since: number, limit = 500): { since: number; epoch: number; rows: ChangeRow[]; omitted: number; text: string } {
  const epoch = graph.epoch();
  const all = changesSince(graph, since, limit + 1);
  const omitted = all.length > limit ? graph.stmt<{ n: number }, [number]>("SELECT count(*) AS n FROM changes WHERE epoch > ?").get(since)!.n - limit : 0;
  const rows = omitted > 0 ? all.slice(all.length - limit) : all;
  const note = omitted > 0 ? `\n… ${plural(omitted, "older change")} omitted; sgx changes --since ${since} --limit ${rows.length + omitted} lists them` : "";
  return { since, epoch, rows, omitted, text: renderChanges(rows, since, epoch) + note };
}
