import type { Graph } from "../db/graph.ts";
import { estimateTokens } from "../render/tokens.ts";
import { noteLines, type Sym } from "../render/symbols.ts";

/** What the session already holds for a symbol: never sent, sent at this body hash, or sent at another. */
export type LedgerState = { state: "new" } | { state: "unchanged"; epoch: number } | { state: "changed"; epoch: number };

export interface Dedup {
  text: string;
  state: LedgerState["state"];
  /** Bytes not sent because the body was already held (0 unless unchanged). */
  savedBytes: number;
}

/**
 * The session ledger ("context HMR", docs/spec.md §8): which symbol versions (by body hash) this
 * session was already sent. Persisted in `ledger(session, handle, body_hash, epoch)`, so short-lived
 * CLI runs can share a session with `--session`. A `ledger_resets` row newer than the session's
 * start drops its entries (compaction dropped what the agent holds).
 */
export class SessionLedger {
  /** True once the reset check ran and nothing was recorded since: lookups within one call skip the query. */
  private synced = false;

  constructor(
    private graph: Graph,
    readonly session: string = crypto.randomUUID(),
  ) {}

  private latestReset(): number {
    return this.graph.stmt<{ ts: number | null }, []>("SELECT max(ts) AS ts FROM ledger_resets").get()?.ts ?? 0;
  }

  /**
   * The last reset this session handled lives in `meta` (`ledger_reset:<session>`), so a reset that
   * happened between two CLI runs of one session still clears what the earlier run recorded.
   */
  private syncResets(): void {
    if (this.synced) return;
    this.synced = true;
    const key = `ledger_reset:${this.session}`;
    const latest = this.latestReset();
    if (latest > Number(this.graph.getMeta(key) ?? "0")) {
      this.graph.tx(() => {
        this.clear();
        this.graph.setMeta(key, String(latest));
      });
    }
  }

  clear(): void {
    this.graph.stmt("DELETE FROM ledger WHERE session = ?").run(this.session);
  }

  lookup(handle: string, bodyHash: string): LedgerState {
    this.syncResets();
    const row = this.graph.stmt<{ body_hash: string; epoch: number }, [string, string]>("SELECT body_hash, epoch FROM ledger WHERE session = ? AND handle = ?").get(this.session, handle);
    if (!row) return { state: "new" };
    return row.body_hash === bodyHash ? { state: "unchanged", epoch: row.epoch } : { state: "changed", epoch: row.epoch };
  }

  /** Forget these handles, so the next `show` sends their source instead of a reference. */
  forget(handles: string[]): void {
    const del = this.graph.stmt("DELETE FROM ledger WHERE session = ? AND handle = ?");
    for (const h of handles) del.run(this.session, h);
  }

  /** Remember what was just sent. */
  record(entries: { handle: string; bodyHash: string }[], epoch: number): void {
    this.syncResets();
    this.synced = false; // the next call re-checks for a reset
    if (entries.length === 0) return;
    this.graph.tx(() => {
      const upsert = this.graph.stmt("INSERT OR REPLACE INTO ledger (session, handle, body_hash, epoch) VALUES (?, ?, ?, ?)");
      for (const e of entries) upsert.run(this.session, e.handle, e.bodyHash, epoch);
    });
  }

  /** Add to the running totals shown as "ledger savings" (bytes and references, all sessions). */
  addSavings(bytes: number, refs: number): void {
    if (refs === 0 && bytes === 0) return;
    this.graph.tx(() => {
      this.graph.setMeta("ledger_saved_bytes", String(Number(this.graph.getMeta("ledger_saved_bytes") ?? "0") + bytes));
      this.graph.setMeta("ledger_saved_refs", String(Number(this.graph.getMeta("ledger_saved_refs") ?? "0") + refs));
    });
  }
}

/** Totals of what the ledger kept out of responses; tokens are an estimate (~4 chars/token). */
export function ledgerSavings(graph: Graph): { refs: number; bytes: number; tokens: number } {
  const bytes = Number(graph.getMeta("ledger_saved_bytes") ?? "0");
  return { refs: Number(graph.getMeta("ledger_saved_refs") ?? "0"), bytes, tokens: estimateTokens("x".repeat(bytes)) };
}

/** Tell every session to forget what it holds (SessionStart on compaction). */
export function resetLedgers(graph: Graph): void {
  const last = graph.stmt<{ ts: number | null }, []>("SELECT max(ts) AS ts FROM ledger_resets").get()?.ts ?? 0;
  graph.stmt("INSERT INTO ledger_resets (ts) VALUES (?)").run(Math.max(Date.now(), last + 1));
}

/** `@k3f9a login ≡ unchanged since sent (epoch 38)`, with the symbol's notes (they may be newer than the body). */
export function referenceText(s: Sym, epoch: number): string {
  return [`${s.handle} ${s.qualname || s.name} ≡ unchanged since sent (epoch ${epoch})`, ...noteLines(s, "")].join("\n");
}

/**
 * The text to send for a symbol's full source (`fullText`): a one-line reference when this session already
 * holds the same body hash, the source marked `changed since sent` when it holds an older version, else as is.
 * `fresh` bypasses the ledger. Call `ledger.record` for what is actually sent.
 */
export function dedupeBody(ledger: SessionLedger, s: Sym, fullText: string, fresh = false): Dedup {
  if (fresh) return { text: fullText, state: "new", savedBytes: 0 };
  const st = ledger.lookup(s.handle, s.bodyHash);
  if (st.state === "unchanged") {
    const text = referenceText(s, st.epoch);
    return { text, state: "unchanged", savedBytes: Math.max(0, fullText.length - text.length) };
  }
  if (st.state === "changed") {
    const nl = fullText.indexOf("\n");
    const mark = ` · changed since sent (epoch ${st.epoch})`;
    return { text: nl < 0 ? fullText + mark : `${fullText.slice(0, nl)}${mark}${fullText.slice(nl)}`, state: "changed", savedBytes: 0 };
  }
  return { text: fullText, state: "new", savedBytes: 0 };
}
