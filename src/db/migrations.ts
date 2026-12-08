/**
 * Schema migrations: TypeScript string constants applied in order and recorded
 * in `migrations`. Never edit an applied migration; append a new one.
 */

import { AGENT_MIGRATION, MAP_SQL } from "./map-schema.ts";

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

/**
 * Deep local git history: one `--numstat` log pass fills `commits`, `commit_files`,
 * `authors` and `file_owners`; refs fill `branches`, `tags` and `remotes`. Churn and
 * co-change (migration 1) keep their meaning and are derived from the same pass.
 */
const M6_GIT = `
CREATE TABLE commits (
  sha            TEXT PRIMARY KEY,
  parents        TEXT NOT NULL DEFAULT '',
  author_name    TEXT NOT NULL DEFAULT '',
  author_email   TEXT NOT NULL DEFAULT '',
  author_ts      INTEGER NOT NULL DEFAULT 0,
  committer_email TEXT NOT NULL DEFAULT '',
  commit_ts      INTEGER NOT NULL DEFAULT 0,
  subject        TEXT NOT NULL DEFAULT '',
  body           TEXT NOT NULL DEFAULT '',
  insertions     INTEGER NOT NULL DEFAULT 0,
  deletions      INTEGER NOT NULL DEFAULT 0,
  files          INTEGER NOT NULL DEFAULT 0,
  merge          INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX commits_ts ON commits(author_ts DESC);
CREATE INDEX commits_author ON commits(author_email);

CREATE TABLE commit_files (
  sha        TEXT NOT NULL REFERENCES commits(sha) ON DELETE CASCADE,
  path       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'M',
  insertions INTEGER NOT NULL DEFAULT 0,
  deletions  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (sha, path)
) WITHOUT ROWID;
CREATE INDEX commit_files_path ON commit_files(path);

CREATE TABLE authors (
  email      TEXT PRIMARY KEY,
  name       TEXT NOT NULL DEFAULT '',
  commits    INTEGER NOT NULL DEFAULT 0,
  first_ts   INTEGER NOT NULL DEFAULT 0,
  last_ts    INTEGER NOT NULL DEFAULT 0,
  insertions INTEGER NOT NULL DEFAULT 0,
  deletions  INTEGER NOT NULL DEFAULT 0,
  files      INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE file_owners (
  path       TEXT NOT NULL,
  email      TEXT NOT NULL,
  commits    INTEGER NOT NULL DEFAULT 0,
  insertions INTEGER NOT NULL DEFAULT 0,
  deletions  INTEGER NOT NULL DEFAULT 0,
  last_ts    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (path, email)
) WITHOUT ROWID;
CREATE INDEX file_owners_email ON file_owners(email);

CREATE TABLE branches (
  name     TEXT PRIMARY KEY,
  sha      TEXT NOT NULL DEFAULT '',
  upstream TEXT,
  ahead    INTEGER NOT NULL DEFAULT 0,
  behind   INTEGER NOT NULL DEFAULT 0,
  is_head  INTEGER NOT NULL DEFAULT 0,
  ts       INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE tags (
  name TEXT PRIMARY KEY,
  sha  TEXT NOT NULL DEFAULT '',
  ts   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE remotes (
  name  TEXT PRIMARY KEY,
  url   TEXT NOT NULL DEFAULT '',
  host  TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT '',
  repo  TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;
`;

/**
 * The GitHub layer, filled by a provider (mock today, the API later). Every row is a
 * cache of someone else's truth, so `synced_ts` and `provider` travel with it.
 */
const M7_GITHUB = `
CREATE TABLE gh_repo (
  slug           TEXT PRIMARY KEY,
  owner          TEXT NOT NULL DEFAULT '',
  name           TEXT NOT NULL DEFAULT '',
  url            TEXT NOT NULL DEFAULT '',
  description    TEXT NOT NULL DEFAULT '',
  default_branch TEXT NOT NULL DEFAULT 'main',
  stars          INTEGER NOT NULL DEFAULT 0,
  open_issues    INTEGER NOT NULL DEFAULT 0,
  provider       TEXT NOT NULL DEFAULT 'mock',
  synced_ts      INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE gh_pulls (
  number         INTEGER PRIMARY KEY,
  title          TEXT NOT NULL DEFAULT '',
  body           TEXT NOT NULL DEFAULT '',
  state          TEXT NOT NULL DEFAULT 'open',
  draft          INTEGER NOT NULL DEFAULT 0,
  author         TEXT NOT NULL DEFAULT '',
  base           TEXT NOT NULL DEFAULT '',
  head           TEXT NOT NULL DEFAULT '',
  created_ts     INTEGER NOT NULL DEFAULT 0,
  updated_ts     INTEGER NOT NULL DEFAULT 0,
  merged_ts      INTEGER NOT NULL DEFAULT 0,
  additions      INTEGER NOT NULL DEFAULT 0,
  deletions      INTEGER NOT NULL DEFAULT 0,
  changed_files  INTEGER NOT NULL DEFAULT 0,
  review_decision TEXT NOT NULL DEFAULT '',
  labels         TEXT NOT NULL DEFAULT '',
  url            TEXT NOT NULL DEFAULT ''
);
CREATE INDEX gh_pulls_state ON gh_pulls(state, updated_ts DESC);

CREATE TABLE gh_pull_files (
  number     INTEGER NOT NULL REFERENCES gh_pulls(number) ON DELETE CASCADE,
  path       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'modified',
  additions  INTEGER NOT NULL DEFAULT 0,
  deletions  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (number, path)
) WITHOUT ROWID;
CREATE INDEX gh_pull_files_path ON gh_pull_files(path);

CREATE TABLE gh_reviews (
  id           TEXT PRIMARY KEY,
  number       INTEGER NOT NULL REFERENCES gh_pulls(number) ON DELETE CASCADE,
  author       TEXT NOT NULL DEFAULT '',
  state        TEXT NOT NULL DEFAULT 'COMMENTED',
  submitted_ts INTEGER NOT NULL DEFAULT 0,
  body         TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;
CREATE INDEX gh_reviews_number ON gh_reviews(number);

CREATE TABLE gh_checks (
  id         TEXT PRIMARY KEY,
  number     INTEGER NOT NULL REFERENCES gh_pulls(number) ON DELETE CASCADE,
  name       TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'completed',
  conclusion TEXT NOT NULL DEFAULT 'success',
  url        TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;
CREATE INDEX gh_checks_number ON gh_checks(number);

CREATE TABLE gh_issues (
  number     INTEGER PRIMARY KEY,
  title      TEXT NOT NULL DEFAULT '',
  body       TEXT NOT NULL DEFAULT '',
  state      TEXT NOT NULL DEFAULT 'open',
  author     TEXT NOT NULL DEFAULT '',
  labels     TEXT NOT NULL DEFAULT '',
  created_ts INTEGER NOT NULL DEFAULT 0,
  updated_ts INTEGER NOT NULL DEFAULT 0,
  url        TEXT NOT NULL DEFAULT ''
);
CREATE INDEX gh_issues_state ON gh_issues(state, updated_ts DESC);
`;

/**
 * The semantic layer: a concept vocabulary derived from the repository, the concepts a judge model
 * assigned to each symbol with its calibrated confidence, and the per-symbol judgements that are not
 * concepts. `enrich_state` holds the body hash each symbol was last judged at, so re-enrichment only
 * sends what changed.
 */
const M8_SEMANTIC = `
CREATE TABLE concepts (
  name     TEXT PRIMARY KEY,
  kind     TEXT NOT NULL DEFAULT 'role',
  detail   TEXT NOT NULL DEFAULT '',
  symbols  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE symbol_concepts (
  symbol_id  INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  concept    TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0,
  rank       INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (symbol_id, concept)
) WITHOUT ROWID;
CREATE INDEX symbol_concepts_concept ON symbol_concepts(concept, confidence DESC);

CREATE TABLE symbol_semantics (
  symbol_id       INTEGER PRIMARY KEY REFERENCES symbols(id) ON DELETE CASCADE,
  api             REAL NOT NULL DEFAULT 0,
  risk            REAL NOT NULL DEFAULT 0,
  risk_confidence REAL NOT NULL DEFAULT 0,
  model           TEXT NOT NULL DEFAULT '',
  judged_ts       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE enrich_state (
  symbol_id INTEGER PRIMARY KEY REFERENCES symbols(id) ON DELETE CASCADE,
  handle    TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  epoch     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX enrich_state_handle ON enrich_state(handle);
`;

/**
 * Verdicts on individual edges, keyed by handle so they survive re-indexing. Resolution guesses when
 * a name is ambiguous (up to five candidates at 0.2) and `tests` edges are three-hop reachability;
 * this is where a judge's answer about a specific edge is kept and re-applied after every index.
 */
const M9_EDGE_JUDGEMENTS = `
CREATE TABLE edge_judgements (
  src_handle TEXT NOT NULL,
  dst_handle TEXT NOT NULL,
  kind       TEXT NOT NULL,
  verdict    REAL NOT NULL DEFAULT 0,
  model      TEXT NOT NULL DEFAULT '',
  judged_ts  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (src_handle, dst_handle, kind)
) WITHOUT ROWID;
CREATE INDEX edge_judgements_src ON edge_judgements(src_handle);
`;

/**
 * Documents (docs/documents.md). `doc_meta` is what a document's front matter claims about itself,
 * `doc_links` the repository paths it points at, and `edges` gains the `documents` kind — which
 * SQLite cannot add to a CHECK constraint in place, so the table is rebuilt around its rows.
 */
const M10_DOCUMENTS = `
CREATE TABLE doc_meta (
  file_id     INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  title       TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  owner       TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT '',
  covers      TEXT NOT NULL DEFAULT ''
);

CREATE TABLE doc_links (
  file_id    INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,
  symbol     TEXT,
  confidence REAL NOT NULL DEFAULT 0.9,
  line       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX doc_links_file ON doc_links(file_id);

CREATE TABLE edges_new (
  src        INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  dst        INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('calls','references','imports','extends','implements','tests','documents')),
  confidence REAL NOT NULL DEFAULT 1.0,
  line       INTEGER NOT NULL DEFAULT 0
);
INSERT INTO edges_new (src, dst, kind, confidence, line) SELECT src, dst, kind, confidence, line FROM edges;
DROP TABLE edges;
ALTER TABLE edges_new RENAME TO edges;
CREATE INDEX edges_src ON edges(src, kind);
CREATE INDEX edges_dst ON edges(dst, kind);
`;


const M11_SOURCES = `
CREATE TABLE sources (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  uri           TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'text',
  trust         TEXT NOT NULL DEFAULT 'untrusted',
  covers        TEXT NOT NULL DEFAULT '',
  ttl_s         INTEGER,
  etag          TEXT,
  last_modified TEXT,
  content_sha   TEXT,
  bytes         INTEGER NOT NULL DEFAULT 0,
  files         INTEGER NOT NULL DEFAULT 0,
  fetched_ts    INTEGER NOT NULL DEFAULT 0,
  changed_ts    INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'ok',
  error         TEXT NOT NULL DEFAULT ''
);

ALTER TABLE files ADD COLUMN source_id INTEGER REFERENCES sources(id) ON DELETE CASCADE;
CREATE INDEX files_source ON files(source_id);
`;

/**
 * Names bound to a declared type, per scope: `b: Builder` inside `extractCsharp`. The resolver
 * binds a member call's receiver through these before falling back to name matching
 * (docs/resolution-precision.md). Replaced wholesale with the file, like symbols and refs.
 */
const M12_LOCALS = `
CREATE TABLE locals (
  file_id   INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  scope_id  INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  type_name TEXT NOT NULL
);
CREATE INDEX locals_scope ON locals(scope_id, name);
CREATE INDEX locals_file ON locals(file_id);
`;

/**
 * Usage telemetry (docs/telemetry.md): one row per tool call and one per session, written by the MCP
 * handler and the CLI. Local to this repository's graph; nothing leaves the machine.
 */
const M13_USAGE = `
CREATE TABLE tool_sessions (
  id          TEXT PRIMARY KEY,
  surface     TEXT NOT NULL DEFAULT 'mcp',
  client      TEXT NOT NULL DEFAULT '',
  client_ver  TEXT NOT NULL DEFAULT '',
  started_ts  INTEGER NOT NULL,
  last_ts     INTEGER NOT NULL,
  calls       INTEGER NOT NULL DEFAULT 0,
  errors      INTEGER NOT NULL DEFAULT 0,
  out_bytes   INTEGER NOT NULL DEFAULT 0,
  saved_bytes INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE tool_calls (
  id          INTEGER PRIMARY KEY,
  session     TEXT NOT NULL,
  seq         INTEGER NOT NULL DEFAULT 0,
  ts          INTEGER NOT NULL,
  tool        TEXT NOT NULL,
  surface     TEXT NOT NULL DEFAULT 'mcp',
  args        TEXT NOT NULL DEFAULT '',
  ms          REAL NOT NULL DEFAULT 0,
  ok          INTEGER NOT NULL DEFAULT 1,
  error       TEXT NOT NULL DEFAULT '',
  out_bytes   INTEGER NOT NULL DEFAULT 0,
  out_tokens  INTEGER NOT NULL DEFAULT 0,
  saved_bytes INTEGER NOT NULL DEFAULT 0,
  epoch       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX tool_calls_session ON tool_calls(session, seq);
CREATE INDEX tool_calls_ts ON tool_calls(ts);
CREATE INDEX tool_calls_tool ON tool_calls(tool, ts);
`;

/**
 * A finding is not a failure (docs/telemetry.md): `check` exits 1 because it found drift, `where`
 * because nothing matched. `outcome` separates those from real errors so the error rate means
 * something; `ok` stays as the index-friendly "not an error".
 */
const M14_OUTCOME = `
ALTER TABLE tool_calls ADD COLUMN outcome TEXT NOT NULL DEFAULT 'ok';
UPDATE tool_calls SET outcome = 'error' WHERE ok = 0;
ALTER TABLE tool_sessions ADD COLUMN findings INTEGER NOT NULL DEFAULT 0;
`;

/**
 * Which agent made the call, on the call itself (docs/usage-breakdown.md). A CLI session is one
 * shell — `cli:<ppid>` — so its agent varies run by run and cannot be read off the session row.
 */
const M15_CALL_CLIENT = `
ALTER TABLE tool_calls ADD COLUMN client TEXT NOT NULL DEFAULT '';
UPDATE tool_calls SET client = coalesce((SELECT s.client FROM tool_sessions s WHERE s.id = tool_calls.session), '');
CREATE INDEX tool_calls_client ON tool_calls(client, ts);
`;

/**
 * Recall (docs/recall.md): what was said and done — agent turns, commits, branches — searchable
 * as text and linked to the files and symbols it touched. Local only; never read by telemetry.
 */
const M16_RECALL = `
CREATE TABLE recall_docs (
  id      INTEGER PRIMARY KEY,
  kind    TEXT NOT NULL,
  ref     TEXT NOT NULL,
  agent   TEXT NOT NULL DEFAULT '',
  session TEXT NOT NULL DEFAULT '',
  ts      INTEGER NOT NULL DEFAULT 0,
  head    TEXT NOT NULL DEFAULT '',
  epoch   INTEGER NOT NULL DEFAULT 0,
  excerpt TEXT NOT NULL DEFAULT '',
  UNIQUE(kind, ref)
);
CREATE INDEX recall_docs_ts ON recall_docs(kind, ts DESC);
CREATE INDEX recall_docs_session ON recall_docs(session);
CREATE VIRTUAL TABLE recall_fts USING fts5(body, tokenize='porter unicode61');
CREATE TABLE recall_links (
  doc       INTEGER NOT NULL REFERENCES recall_docs(id) ON DELETE CASCADE,
  path      TEXT NOT NULL,
  handle    TEXT NOT NULL DEFAULT '',
  body_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX recall_links_doc ON recall_links(doc);
CREATE INDEX recall_links_handle ON recall_links(handle);
CREATE TABLE recall_cursor (
  source   TEXT PRIMARY KEY,
  position TEXT NOT NULL
) WITHOUT ROWID;
`;

/**
 * Routed `where` questions (docs/superpowers/plans/2026-09-21-second-model-proposal.md §A1). One jev
 * `choice` per question per vocabulary: the key carries a fingerprint of the vocabulary the question
 * was routed against, so an enrichment pass that changes the concepts invalidates old routes by
 * construction. `concepts` is the whole ranking (JSON), `abstain` the "none of these" probability.
 */
const M17_ROUTE_CACHE = `
CREATE TABLE route_cache (
  question TEXT NOT NULL,
  vocab    TEXT NOT NULL,
  text     TEXT NOT NULL,
  concepts TEXT NOT NULL,
  abstain  REAL NOT NULL DEFAULT 0,
  model    TEXT NOT NULL DEFAULT '',
  ts       INTEGER NOT NULL,
  PRIMARY KEY (question, vocab)
) WITHOUT ROWID;
`;

/**
 * Generated summaries (B1 of the second-model proposal): one sentence per concept or directory,
 * written by the narrator. Keyed by subject; `source_hash` is the member-set hash it was written
 * from, so a summary whose members changed is hidden rather than served stale. Never an input to
 * concept judgements, edge precision or routing — generated text is payload, not signal.
 */
const M18_SUMMARIES = `
CREATE TABLE summaries (
  subject       TEXT PRIMARY KEY,
  source_hash   TEXT NOT NULL,
  text          TEXT NOT NULL,
  model         TEXT NOT NULL,
  ts            INTEGER NOT NULL,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  usd           REAL NOT NULL DEFAULT 0
) WITHOUT ROWID;
`;

/**
 * Search (docs/v2/agent-speed.md): one row per symbol and per file with split identifier names, doc
 * comment and body lines, under FTS5's porter stemmer so a question's words meet the code's. Rows of a
 * file are rebuilt when its hash in `files` no longer matches `search_files`. `vtext` is what gets
 * embedded. `search_vectors` held one float32 vector per key; vectors now live in the shared store
 * (src/search/vectors.ts), which empties this table on the first refresh.
 */
const M21_SEARCH = `
CREATE TABLE search_docs (
  id         INTEGER PRIMARY KEY,
  path       TEXT NOT NULL,
  key        TEXT NOT NULL,
  kind       TEXT NOT NULL,
  qualname   TEXT NOT NULL,
  line       INTEGER NOT NULL,
  end_line   INTEGER NOT NULL,
  vtext      TEXT NOT NULL DEFAULT '',
  vtext_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX search_docs_path ON search_docs(path);
CREATE INDEX search_docs_key ON search_docs(key);
CREATE VIRTUAL TABLE search_fts USING fts5(name, doc, body, tokenize = 'porter unicode61');
CREATE TABLE search_files (
  path TEXT PRIMARY KEY,
  hash TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE search_vectors (
  key       TEXT PRIMARY KEY,
  text_hash TEXT NOT NULL,
  vec       BLOB NOT NULL
) WITHOUT ROWID;
`;

/**
 * Which search pass last rebuilt a file's rows, so an in-memory vector view (src/search/vectors.ts)
 * patches exactly the files whose rows changed. A content hash can't say that: a file edited and
 * reverted gets new rows under its old hash. Existing rows get rev 1, so a row at 0 afterwards was
 * written by an sgx from before this migration still running on the checkout (src/v2/older.ts).
 */
const M22_SEARCH_REV = `
ALTER TABLE search_files ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
UPDATE search_files SET rev = 1;
CREATE INDEX search_files_rev ON search_files(rev);
INSERT OR IGNORE INTO meta (key, value) VALUES ('search_rev', '1');
`;

export const MIGRATIONS: readonly Migration[] = [
  { id: 1, name: "init", sql: M1_INIT },
  { id: 2, name: "imports-exports", sql: M2_IMPORTS },
  { id: 3, name: "history", sql: M3_HISTORY },
  { id: 4, name: "flavors", sql: M4_FLAVORS },
  { id: 5, name: "lookup", sql: M5_LOOKUP },
  { id: 6, name: "git", sql: M6_GIT },
  { id: 7, name: "github", sql: M7_GITHUB },
  { id: 8, name: "semantic", sql: M8_SEMANTIC },
  { id: 9, name: "edge-judgements", sql: M9_EDGE_JUDGEMENTS },
  { id: 10, name: "documents", sql: M10_DOCUMENTS },
  { id: 11, name: "sources", sql: M11_SOURCES },
  { id: 12, name: "locals", sql: M12_LOCALS },
  { id: 13, name: "usage", sql: M13_USAGE },
  { id: 14, name: "usage-outcome", sql: M14_OUTCOME },
  { id: 15, name: "usage-client", sql: M15_CALL_CLIENT },
  { id: 16, name: "recall", sql: M16_RECALL },
  { id: 17, name: "route-cache", sql: M17_ROUTE_CACHE },
  { id: 18, name: "summaries", sql: M18_SUMMARIES },
  { id: 19, name: "map", sql: MAP_SQL },
  { id: 20, name: "agent", sql: AGENT_MIGRATION },
  { id: 21, name: "search", sql: M21_SEARCH },
  { id: 22, name: "search-rev", sql: M22_SEARCH_REV },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.id;

/**
 * Indexes for the lookups an incremental pass makes on every save. Without them each name a change
 * touched walked all of `refs` through `refs_from`, a table seek per row, and every pass scanned
 * `refs` and `symbols` for routes: minutes to hours per save on a monorepo's index. Not a migration:
 * the build takes 17 s at 30 million refs, and `openGraph` runs before the MCP server answers
 * initialize. `indexRepo` builds them under the index lock instead. The build still holds SQLite's
 * write lock, so another process's `openGraph` can time out once while it runs.
 */
export const PASS_INDEXES = `
CREATE INDEX IF NOT EXISTS refs_member ON refs(member_of);
CREATE INDEX IF NOT EXISTS refs_routes ON refs(from_symbol_id) WHERE name GLOB '[A-Z]* /*';
CREATE INDEX IF NOT EXISTS symbols_routes ON symbols(id) WHERE kind = 'route';
`;
