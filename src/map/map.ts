/**
 * The companion map (docs/companion.md §5): a tree of typed nodes an agent curates beside the code,
 * stored in SQLite and anchored to symbols. Ported from mind-map-mod's pure `lib/mindmap.ts`: same
 * kinds, statuses and node addressing, but every operation writes rows and appends a `map_events` row
 * instead of returning a new tree.
 */
import type { Database } from "bun:sqlite";

export type NodeKind = "topic" | "decision" | "idea" | "risk" | "task";
export const KINDS: readonly NodeKind[] = ["topic", "decision", "idea", "risk", "task"];

/** Allowed statuses per kind; the first is the default. */
export const STATUSES: Record<NodeKind, readonly string[]> = {
  topic: [],
  decision: ["open", "decided"],
  idea: ["proposed", "accepted", "rejected"],
  risk: ["open", "resolved"],
  task: ["todo", "doing", "blocked", "done"],
};

export type AnchorKind = "symbol" | "file" | "concept" | "document";
export type Flag = "frozen" | "ask-first" | "suggested";
export const FLAGS: readonly Flag[] = ["frozen", "ask-first", "suggested"];
export type Author = "agent" | "human" | "seed" | "concepts";

export interface Option {
  label: string;
  note?: string;
}

export interface Anchor {
  kind: AnchorKind;
  target: string;
  /** Symbol body hash when anchored; empty for other kinds. */
  bodyHash: string;
}

export interface MapNode {
  id: string;
  parent: string | null;
  label: string;
  kind: NodeKind;
  status: string;
  note: string;
  options: Option[];
  chosen: string;
  flags: Flag[];
  ownerAgent: string;
  createdBy: Author;
  /** Markdown write-up attached by an explanation or a side answer. */
  doc: string;
  /** Mermaid diagram attached to the node. */
  mermaid: string;
  /** A rewrite of `note` proposed after the node's code changed; the human uses or dismisses it. */
  proposedNote: string;
  anchors: Anchor[];
  children: MapNode[];
}

export interface MapEvent {
  id: number;
  at: number;
  session: string;
  agent: string;
  node: string;
  type: string;
  payload: Record<string, unknown>;
}

export type InboxKind = "answer" | "accept" | "reject" | "ask" | "steer" | "approve";
export interface InboxItem {
  id: number;
  at: number;
  node: string;
  kind: InboxKind;
  text: string;
  status: "pending" | "delivered" | "done";
}

/** Anchor inputs as an agent gives them: names or handles, resolved by an {@link AnchorResolver}. */
export interface AnchorInput {
  symbols?: string[];
  files?: string[];
  concepts?: string[];
  documents?: string[];
}

/** Resolves anchor references for one scope; see anchors.ts. */
export interface AnchorResolver {
  /** A symbol reference to its stored target (a handle) and body hash. */
  symbol(ref: string): { target: string; bodyHash: string } | { candidates: string[] } | { none: true };
  /** The current body hash of a stored symbol target; null when it no longer exists. */
  bodyHash(target: string): string | null;
  /** Whether a file or document path exists in the scope. */
  pathExists(path: string): boolean;
}

export interface NodeFields extends AnchorInput {
  label?: string;
  note?: string;
  kind?: NodeKind;
  status?: string;
  options?: (Option | string)[];
  chosen?: string;
  flags?: Flag[];
  ownerAgent?: string;
  doc?: string;
  mermaid?: string;
  proposedNote?: string;
}

export type Result = { ok: true; message: string; node?: MapNode } | { ok: false; message: string };

/** Who performed an operation, recorded on its event. */
export interface Actor {
  by?: Author;
  agent?: string;
  session?: string;
}

const ROOT = "root";
/** Labels longer than this are refused; the map is for scanning. */
export const MAX_LABEL_WORDS = 5;
/** Above this many children an add succeeds with a warning. */
export const WIDE_CHILDREN = 6;

interface NodeRow {
  id: string;
  parent: string | null;
  position: number;
  label: string;
  kind: string;
  status: string;
  note: string;
  options_json: string;
  chosen: string;
  flags: string;
  owner_agent: string;
  created_by: string;
  doc: string;
  mermaid: string;
  proposed_note: string;
}

const norm = (s: string) => s.trim().toLowerCase();

function cleanOptions(options: (Option | string)[]): Option[] {
  return options
    .map((o) => (typeof o === "string" ? { label: o } : o))
    .filter((o) => o?.label?.trim())
    .map((o) => ({ label: o.label.trim(), ...(o.note?.trim() ? { note: o.note.trim() } : {}) }));
}

/** One scope's map over a database that has the map tables. */
export class MapStore {
  constructor(
    readonly db: Database,
    readonly scope: string,
    readonly resolver: AnchorResolver,
    readonly title = "Project",
  ) {}

  // ---- reading -------------------------------------------------------------------------------

  private rows(): NodeRow[] {
    return this.db
      .query<NodeRow, [string]>(
        "SELECT id, parent, position, label, kind, status, note, options_json, chosen, flags, owner_agent, created_by, doc, mermaid, proposed_note FROM map_nodes WHERE scope = ? ORDER BY position, created_ts",
      )
      .all(this.scope);
  }

  private anchorsByNode(): Map<string, Anchor[]> {
    const out = new Map<string, Anchor[]>();
    const rows = this.db
      .query<{ node: string; kind: AnchorKind; target: string; body_hash: string }, [string]>(
        "SELECT node, kind, target, body_hash FROM map_anchors WHERE scope = ? ORDER BY kind, target",
      )
      .all(this.scope);
    for (const r of rows) {
      const list = out.get(r.node) ?? [];
      list.push({ kind: r.kind, target: r.target, bodyHash: r.body_hash });
      out.set(r.node, list);
    }
    return out;
  }

  /** The whole tree under a synthetic root. */
  tree(): MapNode {
    const anchors = this.anchorsByNode();
    const byParent = new Map<string | null, NodeRow[]>();
    for (const r of this.rows()) {
      const list = byParent.get(r.parent) ?? [];
      list.push(r);
      byParent.set(r.parent, list);
    }
    const build = (r: NodeRow): MapNode => ({
      id: r.id,
      parent: r.parent,
      label: r.label,
      kind: r.kind as NodeKind,
      status: r.status,
      note: r.note,
      options: JSON.parse(r.options_json) as Option[],
      chosen: r.chosen,
      flags: r.flags ? (r.flags.split(",") as Flag[]) : [],
      ownerAgent: r.owner_agent,
      createdBy: r.created_by as Author,
      doc: r.doc,
      mermaid: r.mermaid,
      proposedNote: r.proposed_note,
      anchors: anchors.get(r.id) ?? [],
      children: (byParent.get(r.id) ?? []).map(build),
    });
    return {
      id: ROOT,
      parent: null,
      label: this.title,
      kind: "topic",
      status: "",
      note: "",
      options: [],
      chosen: "",
      flags: [],
      ownerAgent: "",
      createdBy: "agent",
      doc: "",
      mermaid: "",
      proposedNote: "",
      anchors: [],
      children: (byParent.get(null) ?? []).map(build),
    };
  }

  /** Every node, depth first, root excluded. */
  all(): MapNode[] {
    return flatten(this.tree()).slice(1);
  }

  count(): number {
    return this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM map_nodes WHERE scope = ?").get(this.scope)!.n;
  }

  /**
   * A node by id (`n3`), unique case-insensitive label, or path (`A / B`). `root` and `""` are the
   * root. Ambiguous labels resolve to nothing; callers report the candidates.
   */
  find(ref: string): MapNode | undefined {
    const tree = this.tree();
    const wanted = norm(ref);
    if (wanted === "" || wanted === ROOT) return tree;
    const nodes = flatten(tree).slice(1);
    const byId = nodes.find((n) => n.id === ref.trim());
    if (byId) return byId;
    if (ref.includes("/")) {
      let at: MapNode | undefined = tree;
      const parts = ref.split("/").map(norm).filter(Boolean);
      if (parts[0] === norm(tree.label)) parts.shift();
      for (const part of parts) {
        at = at?.children.find((c) => norm(c.label) === part);
        if (!at) return undefined;
      }
      return at;
    }
    const byLabel = nodes.filter((n) => norm(n.label) === wanted);
    return byLabel.length === 1 ? byLabel[0] : undefined;
  }

  /** Nodes anchored to `path` directly or through a symbol in that file. */
  nodesForFile(path: string, symbolsInFile: string[] = []): MapNode[] {
    const p = path.replace(/\\/g, "/").replace(/^\.\//, "");
    const handles = new Set(symbolsInFile);
    return this.all().filter((n) =>
      n.anchors.some((a) => ((a.kind === "file" || a.kind === "document") && (p === a.target || p.endsWith(`/${a.target}`))) || (a.kind === "symbol" && handles.has(a.target))),
    );
  }

  /** Open decisions, proposed ideas and open risks: what waits on the human. */
  needsYou(): MapNode[] {
    return this.all().filter(
      (n) => (n.kind === "decision" && n.status === "open") || (n.kind === "idea" && n.status === "proposed") || n.flags.includes("suggested"),
    );
  }

  events(since = 0, limit = 500): MapEvent[] {
    return this.db
      .query<{ id: number; at: number; session: string; agent: string; node: string; type: string; payload: string }, [string, number, number]>(
        "SELECT id, at, session, agent, node, type, payload FROM map_events WHERE scope = ? AND id > ? ORDER BY id LIMIT ?",
      )
      .all(this.scope, since, limit)
      .map((r) => ({ ...r, payload: JSON.parse(r.payload) as Record<string, unknown> }));
  }

  // ---- writing -------------------------------------------------------------------------------

  private tx<T>(fn: () => T): T {
    return this.db.inTransaction ? fn() : this.db.transaction(fn)();
  }

  private log(type: string, node: string, payload: Record<string, unknown>, actor: Actor): void {
    this.db
      .query("INSERT INTO map_events (scope, at, session, agent, node, type, payload) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(this.scope, Date.now(), actor.session ?? "", actor.agent ?? "", node, type, JSON.stringify(payload));
  }

  private nextId(): string {
    const rows = this.db.query<{ id: string }, [string]>("SELECT id FROM map_nodes WHERE scope = ?").all(this.scope);
    const max = rows.reduce((m, r) => Math.max(m, /^n(\d+)$/.test(r.id) ? Number(r.id.slice(1)) : 0), 0);
    return `n${max + 1}`;
  }

  /** Kind/status/options/chosen merged so the status always fits the kind. */
  private typed(current: { kind: NodeKind; status: string; chosen: string }, f: NodeFields): { kind: NodeKind; status: string } | string {
    const kind = f.kind ?? current.kind;
    if (!KINDS.includes(kind)) return `unknown kind "${kind}" (use ${KINDS.join(", ")})`;
    const allowed = STATUSES[kind];
    const wanted = f.status?.trim().toLowerCase();
    if (wanted && !allowed.includes(wanted)) return `status "${wanted}" does not fit a ${kind} (use ${allowed.join(", ") || "none"})`;
    const decidedNow = kind === "decision" && !!f.chosen?.trim() && f.chosen.trim() !== current.chosen && !wanted;
    const status = wanted ?? (decidedNow ? "decided" : allowed.includes(current.status) ? current.status : (allowed[0] ?? ""));
    return { kind, status };
  }

  private checkLabel(label: string): string | null {
    if (!label) return "label is required";
    if (label.split(/\s+/).length > MAX_LABEL_WORDS) return `label "${label}" is longer than ${MAX_LABEL_WORDS} words; put detail in the note`;
    return null;
  }

  /** Resolve every anchor input before writing anything; an unresolvable one fails the operation. */
  private resolveAnchors(f: AnchorInput): Anchor[] | string {
    const out: Anchor[] = [];
    for (const ref of f.symbols ?? []) {
      const r = this.resolver.symbol(ref.trim());
      if ("none" in r) return `no symbol matches "${ref}"`;
      if ("candidates" in r) return `"${ref}" is ambiguous: ${r.candidates.slice(0, 5).join(", ")}${r.candidates.length > 5 ? ", …" : ""}`;
      out.push({ kind: "symbol", target: r.target, bodyHash: r.bodyHash });
    }
    for (const [kind, list] of [["file", f.files], ["document", f.documents]] as const) {
      for (const raw of list ?? []) {
        const path = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
        if (!this.resolver.pathExists(path)) return `no ${kind} "${path}" in this scope`;
        out.push({ kind, target: path, bodyHash: "" });
      }
    }
    for (const c of f.concepts ?? []) if (c.trim()) out.push({ kind: "concept", target: c.trim(), bodyHash: "" });
    return out;
  }

  private writeAnchors(node: string, anchors: Anchor[], replaceKinds: AnchorKind[]): void {
    for (const k of replaceKinds) this.db.query("DELETE FROM map_anchors WHERE scope = ? AND node = ? AND kind = ?").run(this.scope, node, k);
    for (const a of anchors) {
      this.db
        .query("INSERT OR REPLACE INTO map_anchors (scope, node, kind, target, body_hash) VALUES (?, ?, ?, ?, ?)")
        .run(this.scope, node, a.kind, a.target, a.bodyHash);
    }
  }

  private static anchorKinds(f: AnchorInput): AnchorKind[] {
    const kinds: AnchorKind[] = [];
    if (f.symbols) kinds.push("symbol");
    if (f.files) kinds.push("file");
    if (f.concepts) kinds.push("concept");
    if (f.documents) kinds.push("document");
    return kinds;
  }

  /**
   * Add `label` under `parent` (root when omitted). Re-adding an existing sibling updates it instead
   * of duplicating it, so agents can upsert.
   */
  add(label: string, parent = ROOT, fields: NodeFields = {}, actor: Actor = {}): Result {
    const clean = label.trim();
    const bad = this.checkLabel(clean);
    if (bad) return { ok: false, message: bad };
    const target = this.find(parent);
    if (!target) return { ok: false, message: `no node matches "${parent}"` };
    const existing = target.children.find((c) => norm(c.label) === norm(clean));
    if (existing) return this.update(existing.id, fields, actor);
    const typed = this.typed({ kind: "topic", status: "", chosen: "" }, fields);
    if (typeof typed === "string") return { ok: false, message: typed };
    const anchors = this.resolveAnchors(fields);
    if (typeof anchors === "string") return { ok: false, message: anchors };
    const id = this.nextId();
    const now = Date.now();
    this.tx(() => {
      this.db
        .query(
          `INSERT INTO map_nodes (scope, id, parent, position, label, kind, status, note, options_json, chosen, flags, owner_agent, created_by, created_ts, updated_ts)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.scope,
          id,
          target.id === ROOT ? null : target.id,
          target.children.length,
          clean,
          typed.kind,
          typed.status,
          fields.note?.trim() ?? "",
          JSON.stringify(cleanOptions(fields.options ?? [])),
          fields.chosen?.trim() ?? "",
          (fields.flags ?? []).join(","),
          fields.ownerAgent ?? "",
          actor.by ?? "agent",
          now,
          now,
        );
      this.writeAnchors(id, anchors, []);
      this.log("add", id, { label: clean, parent: target.id, kind: typed.kind }, actor);
    });
    const what = typed.kind === "topic" ? "" : `${typed.kind} `;
    const wide = target.children.length + 1 > WIDE_CHILDREN ? ` (note: "${target.label}" now has ${target.children.length + 1} children; consider grouping)` : "";
    return { ok: true, message: `added ${what}"${clean}" under "${target.label}"${wide}`, node: this.find(id) };
  }

  update(ref: string, fields: NodeFields, actor: Actor = {}): Result {
    const node = this.find(ref);
    if (!node || node.id === ROOT) return { ok: false, message: `no node matches "${ref}"` };
    const label = fields.label?.trim();
    if (label !== undefined) {
      const bad = this.checkLabel(label);
      if (bad) return { ok: false, message: bad };
    }
    const typed = this.typed(node, fields);
    if (typeof typed === "string") return { ok: false, message: typed };
    for (const f of fields.flags ?? []) if (!FLAGS.includes(f)) return { ok: false, message: `unknown flag "${f}" (use ${FLAGS.join(", ")})` };
    const anchors = this.resolveAnchors(fields);
    if (typeof anchors === "string") return { ok: false, message: anchors };
    const next = {
      label: label ?? node.label,
      note: fields.note !== undefined ? fields.note.trim() : node.note,
      options: fields.options ? cleanOptions(fields.options) : node.options,
      chosen: fields.chosen !== undefined ? fields.chosen.trim() : node.chosen,
      flags: fields.flags ?? node.flags,
      ownerAgent: fields.ownerAgent ?? node.ownerAgent,
      doc: fields.doc ?? node.doc,
      mermaid: fields.mermaid ?? node.mermaid,
      // Writing the note settles any proposed rewrite.
      proposedNote: fields.proposedNote ?? (fields.note !== undefined ? "" : node.proposedNote),
    };
    if (typed.kind === "decision" && next.chosen && next.options.length && !next.options.some((o) => norm(o.label) === norm(next.chosen))) {
      return { ok: false, message: `"${next.chosen}" is not an option of "${node.label}" (options: ${next.options.map((o) => o.label).join(" | ")})` };
    }
    this.tx(() => {
      this.db
        .query(
          "UPDATE map_nodes SET label = ?, kind = ?, status = ?, note = ?, options_json = ?, chosen = ?, flags = ?, owner_agent = ?, doc = ?, mermaid = ?, proposed_note = ?, updated_ts = ? WHERE scope = ? AND id = ?",
        )
        .run(next.label, typed.kind, typed.status, next.note, JSON.stringify(next.options), next.chosen, next.flags.join(","), next.ownerAgent, next.doc, next.mermaid, next.proposedNote, Date.now(), this.scope, node.id);
      this.writeAnchors(node.id, anchors, MapStore.anchorKinds(fields));
      const type = typed.kind === "decision" && next.chosen && next.chosen !== node.chosen ? "decide" : "update";
      const { doc: _d, mermaid: _m, ...logged } = fields;
      this.log(type, node.id, { ...logged, ...(fields.doc !== undefined ? { doc: true } : {}), ...(fields.mermaid !== undefined ? { mermaid: true } : {}), by: actor.by ?? "agent" }, actor);
    });
    const message =
      label && label !== node.label
        ? `renamed "${node.label}" to "${label}"`
        : typed.kind === "decision" && next.chosen && next.chosen !== node.chosen
          ? `decided "${node.label}": ${next.chosen}`
          : typed.status && typed.status !== node.status
            ? `marked "${node.label}" ${typed.status}`
            : `updated "${node.label}"`;
    return { ok: true, message, node: this.find(node.id) };
  }

  /** Settle a decision on one of its options. */
  decide(ref: string, option: string, actor: Actor = {}): Result {
    const node = this.find(ref);
    if (!node || node.id === ROOT) return { ok: false, message: `no node matches "${ref}"` };
    if (node.kind !== "decision") return { ok: false, message: `"${node.label}" is a ${node.kind}, not a decision` };
    const match = node.options.find((o) => norm(o.label) === norm(option));
    return this.update(node.id, { chosen: match?.label ?? option, status: "decided" }, actor);
  }

  remove(ref: string, actor: Actor = {}): Result {
    const node = this.find(ref);
    if (!node) return { ok: false, message: `no node matches "${ref}"` };
    if (node.id === ROOT) return { ok: false, message: "cannot remove the root" };
    const ids = flatten(node).map((n) => n.id);
    this.tx(() => {
      for (const id of ids) {
        this.db.query("DELETE FROM map_nodes WHERE scope = ? AND id = ?").run(this.scope, id);
        this.db.query("DELETE FROM map_anchors WHERE scope = ? AND node = ?").run(this.scope, id);
      }
      this.log("remove", node.id, { label: node.label, descendants: ids.length - 1 }, actor);
    });
    return { ok: true, message: `removed "${node.label}" and ${ids.length - 1} descendants` };
  }

  move(ref: string, newParent: string, actor: Actor = {}): Result {
    const node = this.find(ref);
    const dest = this.find(newParent);
    if (!node) return { ok: false, message: `no node matches "${ref}"` };
    if (!dest) return { ok: false, message: `no node matches "${newParent}"` };
    if (node.id === ROOT) return { ok: false, message: "cannot move the root" };
    if (flatten(node).some((n) => n.id === dest.id)) return { ok: false, message: "cannot move a node under itself" };
    if ((node.parent ?? ROOT) === dest.id) return { ok: true, message: "already there", node };
    this.tx(() => {
      this.db
        .query("UPDATE map_nodes SET parent = ?, position = ?, updated_ts = ? WHERE scope = ? AND id = ?")
        .run(dest.id === ROOT ? null : dest.id, dest.children.length, Date.now(), this.scope, node.id);
      this.log("move", node.id, { from: node.parent ?? ROOT, to: dest.id }, actor);
    });
    return { ok: true, message: `moved "${node.label}" under "${dest.label}"`, node: this.find(node.id) };
  }

  /** Record where the agent is working; the UI draws its marker from the latest focus event. */
  focus(ref: string, actor: Actor = {}): Result {
    const node = this.find(ref);
    if (!node || node.id === ROOT) return { ok: false, message: `no node matches "${ref}"` };
    this.log("focus", node.id, {}, actor);
    return { ok: true, message: `focus on "${node.label}"`, node };
  }

  /** The node of the most recent focus event, if it still exists. */
  currentFocus(): MapNode | undefined {
    const row = this.db
      .query<{ node: string }, [string]>("SELECT node FROM map_events WHERE scope = ? AND type = 'focus' ORDER BY id DESC LIMIT 1")
      .get(this.scope);
    return row ? this.find(row.node) : undefined;
  }

  /** Record that the agent touched (read or edited) nodes' code; drives the live markers. */
  touch(nodes: string[], type: "read" | "edit", path: string, actor: Actor = {}): void {
    if (nodes.length === 0) return;
    this.tx(() => {
      for (const n of nodes) this.log(type, n, { path }, actor);
    });
  }

  // ---- inbox ---------------------------------------------------------------------------------

  /** Queue something from the page for the agent: an answer, accepted idea, approval or steer. */
  post(kind: InboxKind, text: string, node = ""): InboxItem {
    const at = Date.now();
    const id = Number(
      this.db.query("INSERT INTO map_inbox (scope, at, node, kind, text) VALUES (?, ?, ?, ?, ?)").run(this.scope, at, node, kind, text.trim()).lastInsertRowid,
    );
    return { id, at, node, kind, text: text.trim(), status: "pending" };
  }

  /** Pending items, oldest first. `deliver` marks them delivered so they are handed over once. */
  inbox(deliver = false): InboxItem[] {
    const items = this.db
      .query<InboxItem, [string]>("SELECT id, at, node, kind, text, status FROM map_inbox WHERE scope = ? AND status = 'pending' ORDER BY id")
      .all(this.scope);
    if (deliver && items.length) {
      this.tx(() => {
        for (const i of items) this.db.query("UPDATE map_inbox SET status = 'delivered' WHERE id = ?").run(i.id);
      });
    }
    return items;
  }

  /** Mark an item handled. */
  ack(id: number): boolean {
    return this.db.query("UPDATE map_inbox SET status = 'done' WHERE scope = ? AND id = ?").run(this.scope, id).changes > 0;
  }

  /** Remove every node, anchor and pending inbox item in this scope; events stay as history. */
  clear(actor: Actor = {}): void {
    this.tx(() => {
      this.db.query("DELETE FROM map_nodes WHERE scope = ?").run(this.scope);
      this.db.query("DELETE FROM map_anchors WHERE scope = ?").run(this.scope);
      this.log("clear", ROOT, {}, actor);
    });
  }
}

export function flatten(node: MapNode): MapNode[] {
  return [node, ...node.children.flatMap(flatten)];
}
