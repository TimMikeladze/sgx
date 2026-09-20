/**
 * Schema migrations: TypeScript string constants applied in order and recorded
 * in `migrations`. Never edit an applied migration; append a new one.
 */

export interface Migration {
  id: number;
  name: string;
  sql: string;
}

const M1_INIT = `
CREATE TABLE files (
  id        INTEGER PRIMARY KEY,
  path      TEXT NOT NULL UNIQUE,
  lang      TEXT NOT NULL DEFAULT '',
  hash      TEXT NOT NULL DEFAULT '',
  size      INTEGER NOT NULL DEFAULT 0,
  mtime_ms  REAL NOT NULL DEFAULT 0,
  loc       INTEGER NOT NULL DEFAULT 0,
  epoch     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE symbols (
  id          INTEGER PRIMARY KEY,
  file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  parent_id   INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  handle      TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  qualname    TEXT NOT NULL,
  kind        TEXT NOT NULL,
  start_line  INTEGER NOT NULL,
  end_line    INTEGER NOT NULL,
  start_byte  INTEGER NOT NULL,
  end_byte    INTEGER NOT NULL,
  signature   TEXT NOT NULL DEFAULT '',
  doc         TEXT NOT NULL DEFAULT '',
  exported    INTEGER NOT NULL DEFAULT 0,
  complexity  INTEGER NOT NULL DEFAULT 1,
  sig_hash    TEXT NOT NULL DEFAULT '',
  body_hash   TEXT NOT NULL DEFAULT '',
  epoch       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX symbols_file ON symbols(file_id, start_line);
CREATE INDEX symbols_parent ON symbols(parent_id);
CREATE INDEX symbols_name ON symbols(name);
CREATE INDEX symbols_qualname ON symbols(qualname);

CREATE TABLE refs (
  id             INTEGER PRIMARY KEY,
  file_id        INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  from_symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  member_of      TEXT,
  kind           TEXT NOT NULL,
  line           INTEGER NOT NULL DEFAULT 0,
  import_source  TEXT
);
CREATE INDEX refs_file ON refs(file_id);
CREATE INDEX refs_name ON refs(name);
CREATE INDEX refs_from ON refs(from_symbol_id);

CREATE TABLE edges (
  src        INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  dst        INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('calls','references','imports','extends','implements','tests')),
  confidence REAL NOT NULL DEFAULT 1.0,
  line       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX edges_src ON edges(src, kind);
CREATE INDEX edges_dst ON edges(dst, kind);

CREATE TABLE cochange (
  file_a  INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  file_b  INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  count   INTEGER NOT NULL,
  support REAL NOT NULL,
  PRIMARY KEY (file_a, file_b)
) WITHOUT ROWID;
CREATE INDEX cochange_b ON cochange(file_b);

CREATE TABLE churn (
  file_id        INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  commits        INTEGER NOT NULL DEFAULT 0,
  commits_90d    INTEGER NOT NULL DEFAULT 0,
  last_commit_ts INTEGER NOT NULL DEFAULT 0,
  authors        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE changes (
  id     INTEGER PRIMARY KEY,
  epoch  INTEGER NOT NULL,
  ts     INTEGER NOT NULL,
  handle TEXT NOT NULL,
  path   TEXT NOT NULL,
  kind   TEXT NOT NULL CHECK (kind IN ('added','removed','body','signature','moved')),
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX changes_epoch ON changes(epoch);

CREATE TABLE notes (
  id           INTEGER PRIMARY KEY,
  handle       TEXT NOT NULL,
  text         TEXT NOT NULL,
  author       TEXT NOT NULL DEFAULT '',
  created_ts   INTEGER NOT NULL,
  body_hash_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX notes_handle ON notes(handle);

CREATE TABLE ledger (
  session   TEXT NOT NULL,
  handle    TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  epoch     INTEGER NOT NULL,
  PRIMARY KEY (session, handle)
) WITHOUT ROWID;

CREATE TABLE ledger_resets (
  ts INTEGER NOT NULL
);

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE VIRTUAL TABLE symbols_fts USING fts5(
  name, qualname, path, doc,
  tokenize = 'trigram'
);

INSERT INTO meta (key, value) VALUES ('epoch', '0');
`;

/**
 * Import bindings and export records as written (so resolution can be replayed from the
 * graph alone), the entry-point and test-file flags on files.
 */
const M2_IMPORTS = `
CREATE TABLE imports (
  id             INTEGER PRIMARY KEY,
  file_id        INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  source         TEXT NOT NULL,
  imported       TEXT NOT NULL DEFAULT '',
  local          TEXT,
  kind           TEXT NOT NULL DEFAULT 'static',
  type_only      INTEGER NOT NULL DEFAULT 0,
  line           INTEGER NOT NULL DEFAULT 0,
  target_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL
);
CREATE INDEX imports_file ON imports(file_id);
CREATE INDEX imports_target ON imports(target_file_id);

CREATE TABLE exports (
  file_id  INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  exported TEXT NOT NULL,
  local    TEXT NOT NULL,
  line     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX exports_file ON exports(file_id);

ALTER TABLE files ADD COLUMN entry INTEGER NOT NULL DEFAULT 0;
ALTER TABLE files ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;
`;

/** One row per committed epoch: graph size over time, for the UI's sparklines and "+N today" deltas. */
const M3_HISTORY = `
CREATE TABLE history (
  epoch   INTEGER PRIMARY KEY,
  ts      INTEGER NOT NULL,
  files   INTEGER NOT NULL,
  symbols INTEGER NOT NULL,
  edges   INTEGER NOT NULL,
  cold    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX history_ts ON history(ts);
`;

/** Package-scoped ecosystem flavors and the static evidence that activated them. */
const M4_FLAVORS = `
CREATE TABLE packages (
  root          TEXT PRIMARY KEY,
  manifest_path TEXT,
  name          TEXT
) WITHOUT ROWID;

CREATE TABLE flavors (
  package_root TEXT NOT NULL REFERENCES packages(root) ON DELETE CASCADE,
  flavor       TEXT NOT NULL,
  label        TEXT NOT NULL,
  version      TEXT,
  confidence   REAL NOT NULL,
  traits_json  TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (package_root, flavor)
) WITHOUT ROWID;
CREATE INDEX flavors_flavor ON flavors(flavor);

CREATE TABLE flavor_evidence (
  package_root TEXT NOT NULL,
  flavor       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('dependency','config','convention','import','syntax')),
  source       TEXT NOT NULL,
  detail       TEXT NOT NULL,
  weight       REAL NOT NULL,
  PRIMARY KEY (package_root, flavor, kind, source, detail),
  FOREIGN KEY (package_root, flavor) REFERENCES flavors(package_root, flavor) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX flavor_evidence_source ON flavor_evidence(source);
`;

const M5_LOOKUP = `
ALTER TABLE files ADD COLUMN parse_status TEXT NOT NULL DEFAULT 'unknown';
INSERT INTO meta (key, value) VALUES ('lookup_incarnation', lower(hex(randomblob(16))));
`;

export const MIGRATIONS: readonly Migration[] = [
  { id: 1, name: "init", sql: M1_INIT },
  { id: 2, name: "imports-exports", sql: M2_IMPORTS },
  { id: 3, name: "history", sql: M3_HISTORY },
  { id: 4, name: "flavors", sql: M4_FLAVORS },
  { id: 5, name: "lookup", sql: M5_LOOKUP },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.id;
