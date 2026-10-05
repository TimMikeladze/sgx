/**
 * Map tables (docs/companion.md §3). One schema for every scope: a repository's own map lives in its
 * `graph.db` under scope `""`; project and workspace maps live in the registry under `project:<slug>`
 * and `workspace:<slug>`. `IF NOT EXISTS` so the registry, which has no migration table, can apply it
 * on every open.
 */
export const MAP_SQL = `
CREATE TABLE IF NOT EXISTS map_nodes (
  scope         TEXT NOT NULL DEFAULT '',
  id            TEXT NOT NULL,
  parent        TEXT,
  position      INTEGER NOT NULL DEFAULT 0,
  label         TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'topic',
  status        TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  options_json  TEXT NOT NULL DEFAULT '[]',
  chosen        TEXT NOT NULL DEFAULT '',
  flags         TEXT NOT NULL DEFAULT '',
  owner_agent   TEXT NOT NULL DEFAULT '',
  created_by    TEXT NOT NULL DEFAULT 'agent',
  created_ts    INTEGER NOT NULL,
  updated_ts    INTEGER NOT NULL,
  PRIMARY KEY (scope, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS map_nodes_parent ON map_nodes(scope, parent, position);

CREATE TABLE IF NOT EXISTS map_anchors (
  scope     TEXT NOT NULL DEFAULT '',
  node      TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('symbol','file','concept','document')),
  target    TEXT NOT NULL,
  body_hash TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (scope, node, kind, target)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS map_anchors_target ON map_anchors(kind, target);

CREATE TABLE IF NOT EXISTS map_events (
  id      INTEGER PRIMARY KEY,
  scope   TEXT NOT NULL DEFAULT '',
  at      INTEGER NOT NULL,
  session TEXT NOT NULL DEFAULT '',
  agent   TEXT NOT NULL DEFAULT '',
  node    TEXT NOT NULL DEFAULT '',
  type    TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS map_events_scope ON map_events(scope, id);

CREATE TABLE IF NOT EXISTS map_inbox (
  id     INTEGER PRIMARY KEY,
  scope  TEXT NOT NULL DEFAULT '',
  at     INTEGER NOT NULL,
  node   TEXT NOT NULL DEFAULT '',
  kind   TEXT NOT NULL,
  text   TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
);
CREATE INDEX IF NOT EXISTS map_inbox_pending ON map_inbox(scope, status);
`;

/**
 * What the agent is doing, for the page (docs/companion.md §8): one JSON value per key (`session`,
 * `goal`, `mod`), and the timeline feed. Written by the Claude Code mod through the UI server.
 */
export const AGENT_SQL = `
CREATE TABLE IF NOT EXISTS agent_state (
  scope      TEXT NOT NULL DEFAULT '',
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  updated_ts INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS agent_feed (
  id      INTEGER PRIMARY KEY,
  scope   TEXT NOT NULL DEFAULT '',
  at      INTEGER NOT NULL,
  turn    TEXT NOT NULL DEFAULT '',
  kind    TEXT NOT NULL,
  title   TEXT NOT NULL,
  body    TEXT NOT NULL DEFAULT '',
  mermaid TEXT NOT NULL DEFAULT '',
  file    TEXT NOT NULL DEFAULT '',
  node    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS agent_feed_scope ON agent_feed(scope, id);
`;

/** Columns added after the map tables first shipped: node write-ups and page-request payloads. */
export const MAP_COLUMNS: readonly [table: string, column: string, decl: string][] = [
  ["map_nodes", "doc", "TEXT NOT NULL DEFAULT ''"],
  ["map_nodes", "mermaid", "TEXT NOT NULL DEFAULT ''"],
  ["map_nodes", "proposed_note", "TEXT NOT NULL DEFAULT ''"],
  ["map_inbox", "payload", "TEXT NOT NULL DEFAULT '{}'"],
];

/** Migration 20's SQL for a graph database. */
export const AGENT_MIGRATION = `${MAP_COLUMNS.map(([t, c, d]) => `ALTER TABLE ${t} ADD COLUMN ${c} ${d};`).join("\n")}\n${AGENT_SQL}`;

/** The registry has no migration table: add whichever columns are missing on every open. */
export function ensureMapColumns(db: { query: (sql: string) => { all: () => unknown[] }; exec: (sql: string) => void }): void {
  for (const [t, c, d] of MAP_COLUMNS) {
    const cols = (db.query(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((r) => r.name);
    if (!cols.includes(c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`);
  }
}
