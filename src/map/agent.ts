/**
 * Agent-side state the page shows next to the map (docs/companion.md §7–8): the session (turn, plan,
 * subagents, branches) and goal as JSON values, the timeline feed, and page requests. The Claude Code
 * mod writes these through the UI server; other agents never do, so the page hides what needs them.
 */
import type { Database } from "bun:sqlite";
import type { InboxItem } from "./map.ts";

export const FEED_LIMIT = 200;
/** The mod claims requests every ~1.5 s; silence longer than this means it is gone. */
export const MOD_ALIVE_MS = 10_000;

export type FeedKind = "activity" | "explain" | "diagram" | "map" | "prompt" | "answer" | "you" | "side" | "branch";

export interface FeedEvent {
  id: number;
  at: number;
  turnId: string;
  kind: FeedKind;
  title: string;
  body: string;
  mermaid: string;
  file: string;
  nodeId: string;
}

/** What the page can ask for. `side` and `branch` work needs the Claude mod; the rest any agent reads from the inbox. */
export const REQUEST_KINDS = ["explain", "diagram", "ask", "map", "ideas", "risks", "prompt", "decide", "accept", "branch", "adopt", "discard"] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

export interface PageRequest {
  kind: RequestKind;
  mode?: "side" | "main";
  nodeId?: string;
  nodeIds?: string[];
  question?: string;
  choice?: string;
  branch?: string;
  prototype?: boolean;
  /** Request id the page follows (`r-…`). */
  req?: string;
}

export interface ClaimedRequest extends PageRequest {
  id: number;
  req: string;
}

export class AgentStore {
  constructor(
    readonly db: Database,
    readonly scope: string,
  ) {}

  get<T>(key: string): T | null {
    const row = this.db.query<{ value: string }, [string, string]>("SELECT value FROM agent_state WHERE scope = ? AND key = ?").get(this.scope, key);
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  set(key: string, value: unknown): void {
    if (value === null || value === undefined) this.db.query("DELETE FROM agent_state WHERE scope = ? AND key = ?").run(this.scope, key);
    else this.db.query("INSERT OR REPLACE INTO agent_state (scope, key, value, updated_ts) VALUES (?, ?, ?, ?)").run(this.scope, key, JSON.stringify(value), Date.now());
  }

  /** Append to the feed, keeping the newest {@link FEED_LIMIT}. */
  push(e: Partial<Omit<FeedEvent, "id" | "at">> & { kind: FeedKind; title: string }): FeedEvent {
    const at = Date.now();
    const id = Number(
      this.db
        .query("INSERT INTO agent_feed (scope, at, turn, kind, title, body, mermaid, file, node) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(this.scope, at, e.turnId ?? "", e.kind, e.title.slice(0, 2000), (e.body ?? "").slice(0, 20000), e.mermaid ?? "", e.file ?? "", e.nodeId ?? "").lastInsertRowid,
    );
    this.db.query("DELETE FROM agent_feed WHERE scope = ? AND id <= ?").run(this.scope, id - FEED_LIMIT);
    return { id, at, turnId: e.turnId ?? "", kind: e.kind, title: e.title, body: e.body ?? "", mermaid: e.mermaid ?? "", file: e.file ?? "", nodeId: e.nodeId ?? "" };
  }

  feed(): FeedEvent[] {
    return this.db
      .query<{ id: number; at: number; turn: string; kind: FeedKind; title: string; body: string; mermaid: string; file: string; node: string }, [string]>(
        "SELECT id, at, turn, kind, title, body, mermaid, file, node FROM agent_feed WHERE scope = ? ORDER BY id",
      )
      .all(this.scope)
      .map((r) => ({ id: r.id, at: r.at, turnId: r.turn, kind: r.kind, title: r.title, body: r.body, mermaid: r.mermaid, file: r.file, nodeId: r.node }));
  }

  /** Queue a page request in the map inbox. Main-loop kinds are readable by any agent as inbox items. */
  request(r: PageRequest): ClaimedRequest {
    const req = r.req ?? `r-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const text = r.question ?? r.choice ?? "";
    const id = Number(
      this.db
        .query("INSERT INTO map_inbox (scope, at, node, kind, text, status, payload) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
        .run(this.scope, Date.now(), r.nodeId ?? "", `request:${r.kind}`, text, JSON.stringify({ ...r, req })).lastInsertRowid,
    );
    return { ...r, id, req };
  }

  /** The mod takes every pending page request (and says it is alive by asking). */
  claim(): ClaimedRequest[] {
    this.set("mod", { seen: Date.now() });
    const rows = this.db
      .query<{ id: number; payload: string }, [string]>("SELECT id, payload FROM map_inbox WHERE scope = ? AND status = 'pending' AND kind LIKE 'request:%' ORDER BY id")
      .all(this.scope);
    for (const r of rows) this.db.query("UPDATE map_inbox SET status = 'done' WHERE id = ?").run(r.id);
    return rows.map((r) => ({ ...(JSON.parse(r.payload) as PageRequest & { req: string }), id: r.id }));
  }

  /** Requests no agent has picked up yet, for the page's "queued" markers. */
  queued(): ClaimedRequest[] {
    return this.db
      .query<{ id: number; payload: string }, [string]>("SELECT id, payload FROM map_inbox WHERE scope = ? AND status IN ('pending','delivered') AND kind LIKE 'request:%' ORDER BY id")
      .all(this.scope)
      .map((r) => ({ ...(JSON.parse(r.payload) as PageRequest & { req: string }), id: r.id }));
  }

  modConnected(now = Date.now()): boolean {
    const seen = this.get<{ seen: number }>("mod")?.seen ?? 0;
    return now - seen < MOD_ALIVE_MS;
  }

  /** A cheap fingerprint of everything the page shows, so the server knows when to tell it to refetch. */
  version(): string {
    const q = (sql: string) => (this.db.query<{ v: number | null }, [string]>(sql).get(this.scope)?.v ?? 0);
    return [
      q("SELECT MAX(id) AS v FROM map_events WHERE scope = ?"),
      q("SELECT MAX(id) AS v FROM agent_feed WHERE scope = ?"),
      q("SELECT MAX(updated_ts) AS v FROM agent_state WHERE scope = ? AND key != 'mod'"),
      q("SELECT COUNT(*) AS v FROM map_inbox WHERE scope = ? AND status = 'pending'"),
      q("SELECT MAX(id) AS v FROM map_inbox WHERE scope = ?"),
    ].join(":");
  }
}

/** A request rendered as an inbox line for agents without the mod (`mindmap inbox`). */
export function describeRequest(i: InboxItem & { payload?: string }): string {
  return i.text;
}
