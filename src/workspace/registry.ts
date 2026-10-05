/**
 * The registry: workspaces, projects and repositories, plus the cross-repo links derived from
 * package names. It lives outside every repository (`$SGX_HOME/registry.db`, default `~/.sgx`) and
 * holds no symbols — delete it and each repository still works on its own.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { applyPragmas } from "../db/graph.ts";
import { AGENT_SQL, ensureMapColumns, MAP_SQL } from "../map/schema.ts";

export const REGISTRY_FILE = "registry.db";
/** Pass as `home` for a throwaway registry: structure with nothing on disk. */
export const MEMORY_REGISTRY = ":memory:";
export const DEFAULT_WORKSPACE = "default";

export interface WorkspaceRow {
  id: number;
  slug: string;
  name: string;
  createdTs: number;
}

export interface ProjectRow {
  id: number;
  workspaceId: number;
  slug: string;
  name: string;
  createdTs: number;
}

export interface RepoRow {
  id: number;
  projectId: number;
  slug: string;
  name: string;
  root: string;
  remote: string;
  defaultBranch: string;
  addedTs: number;
}

/** A repository with the project and workspace it belongs to. */
export interface RepoEntry extends RepoRow {
  project: string;
  workspace: string;
  workspaceId: number;
  /** Whether `root` still exists on disk. */
  present: boolean;
}

/** One repository importing a package another repository publishes. */
export interface LinkRow {
  fromRepo: string;
  toRepo: string;
  package: string;
  files: string[];
  count: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id         INTEGER PRIMARY KEY,
  slug       TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  created_ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id           INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  slug         TEXT NOT NULL,
  name         TEXT NOT NULL,
  created_ts   INTEGER NOT NULL,
  UNIQUE (workspace_id, slug)
);

CREATE TABLE IF NOT EXISTS repos (
  id             INTEGER PRIMARY KEY,
  project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug           TEXT NOT NULL,
  name           TEXT NOT NULL,
  root           TEXT NOT NULL UNIQUE,
  remote         TEXT NOT NULL DEFAULT '',
  default_branch TEXT NOT NULL DEFAULT 'main',
  added_ts       INTEGER NOT NULL,
  UNIQUE (project_id, slug)
);

CREATE TABLE IF NOT EXISTS repo_packages (
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  name    TEXT NOT NULL,
  path    TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (repo_id, name)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS repo_packages_name ON repo_packages(name);

CREATE TABLE IF NOT EXISTS links (
  from_repo INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  to_repo   INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  package   TEXT NOT NULL,
  files     TEXT NOT NULL DEFAULT '',
  count     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (from_repo, to_repo, package)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS links_to ON links(to_repo);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
`;

export interface Registry {
  readonly home: string;
  readonly dbPath: string;
  readonly db: Database;
  close(): void;
}

/** `$SGX_HOME`, else `~/.sgx`. Tests point it at a temp directory. */
export function sgxHome(): string {
  return process.env.SGX_HOME ? resolve(process.env.SGX_HOME) : join(homedir(), ".sgx");
}

/** The registry only if it has been created; single-repo commands must not create it as a side effect. */
export function openRegistryIfExists(home: string = sgxHome()): Registry | null {
  return existsSync(join(home, REGISTRY_FILE)) ? openRegistry(home) : null;
}

export function openRegistry(home: string = sgxHome()): Registry {
  const memory = home === MEMORY_REGISTRY;
  if (!memory) mkdirSync(home, { recursive: true });
  const dbPath = memory ? MEMORY_REGISTRY : join(home, REGISTRY_FILE);
  const db = new Database(dbPath, { create: true, strict: true });
  applyPragmas(db);
  db.exec(SCHEMA);
  db.exec(MAP_SQL);
  ensureMapColumns(db);
  db.exec(AGENT_SQL);
  return { home, dbPath, db, close: () => db.close() };
}

const now = () => Date.now();

export const slugify = (text: string): string =>
  text.trim().toLowerCase().replace(/[^a-z0-9._/-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";

function getMeta(reg: Registry, key: string): string | undefined {
  return reg.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value;
}

export function setMeta(reg: Registry, key: string, value: string): void {
  reg.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
}

export function listWorkspaces(reg: Registry): WorkspaceRow[] {
  return reg.db.query<WorkspaceRow, []>("SELECT id, slug, name, created_ts AS createdTs FROM workspaces ORDER BY slug").all();
}

export function findWorkspace(reg: Registry, slug: string): WorkspaceRow | null {
  return reg.db.query<WorkspaceRow, [string]>("SELECT id, slug, name, created_ts AS createdTs FROM workspaces WHERE slug = ?").get(slug) ?? null;
}

export function ensureWorkspace(reg: Registry, slug: string, name?: string): WorkspaceRow {
  const s = slugify(slug);
  const found = findWorkspace(reg, s);
  if (found) return found;
  reg.db.query("INSERT INTO workspaces (slug, name, created_ts) VALUES (?, ?, ?)").run(s, name ?? s, now());
  return findWorkspace(reg, s)!;
}

/** The workspace commands act on: `$SGX_WORKSPACE`, else the stored one, else `default` (created). */
export function activeWorkspace(reg: Registry): WorkspaceRow {
  const wanted = process.env.SGX_WORKSPACE || getMeta(reg, "active_workspace");
  if (wanted) {
    const found = findWorkspace(reg, slugify(wanted));
    if (found) return found;
  }
  const first = listWorkspaces(reg)[0];
  return first ?? ensureWorkspace(reg, DEFAULT_WORKSPACE);
}

export function setActiveWorkspace(reg: Registry, slug: string): WorkspaceRow {
  const ws = ensureWorkspace(reg, slug);
  setMeta(reg, "active_workspace", ws.slug);
  return ws;
}

export function removeWorkspace(reg: Registry, slug: string): boolean {
  const ws = findWorkspace(reg, slugify(slug));
  if (!ws) return false;
  reg.db.query("DELETE FROM workspaces WHERE id = ?").run(ws.id);
  if (getMeta(reg, "active_workspace") === ws.slug) reg.db.query("DELETE FROM meta WHERE key = 'active_workspace'").run();
  return true;
}

export function listProjects(reg: Registry, workspaceId: number): ProjectRow[] {
  return reg.db
    .query<ProjectRow, [number]>("SELECT id, workspace_id AS workspaceId, slug, name, created_ts AS createdTs FROM projects WHERE workspace_id = ? ORDER BY slug")
    .all(workspaceId);
}

export function findProject(reg: Registry, workspaceId: number, slug: string): ProjectRow | null {
  return (
    reg.db
      .query<ProjectRow, [number, string]>("SELECT id, workspace_id AS workspaceId, slug, name, created_ts AS createdTs FROM projects WHERE workspace_id = ? AND slug = ?")
      .get(workspaceId, slug) ?? null
  );
}

export function ensureProject(reg: Registry, workspaceId: number, slug: string, name?: string): ProjectRow {
  const s = slugify(slug);
  const found = findProject(reg, workspaceId, s);
  if (found) return found;
  reg.db.query("INSERT INTO projects (workspace_id, slug, name, created_ts) VALUES (?, ?, ?, ?)").run(workspaceId, s, name ?? s, now());
  return findProject(reg, workspaceId, s)!;
}

export function removeProject(reg: Registry, workspaceId: number, slug: string): boolean {
  const p = findProject(reg, workspaceId, slugify(slug));
  if (!p) return false;
  reg.db.query("DELETE FROM projects WHERE id = ?").run(p.id);
  return true;
}

const REPO_SELECT = `
  SELECT r.id, r.project_id AS projectId, r.slug, r.name, r.root, r.remote, r.default_branch AS defaultBranch,
         r.added_ts AS addedTs, p.slug AS project, w.slug AS workspace, w.id AS workspaceId
  FROM repos r JOIN projects p ON p.id = r.project_id JOIN workspaces w ON w.id = p.workspace_id`;

const withPresence = (rows: Omit<RepoEntry, "present">[]): RepoEntry[] => rows.map((r) => ({ ...r, present: existsSync(r.root) }));

export function listRepos(reg: Registry, filter: { workspaceId?: number; projectId?: number } = {}): RepoEntry[] {
  if (filter.projectId !== undefined) {
    return withPresence(reg.db.query<Omit<RepoEntry, "present">, [number]>(`${REPO_SELECT} WHERE r.project_id = ? ORDER BY r.slug`).all(filter.projectId));
  }
  if (filter.workspaceId !== undefined) {
    return withPresence(reg.db.query<Omit<RepoEntry, "present">, [number]>(`${REPO_SELECT} WHERE w.id = ? ORDER BY p.slug, r.slug`).all(filter.workspaceId));
  }
  return withPresence(reg.db.query<Omit<RepoEntry, "present">, []>(`${REPO_SELECT} ORDER BY w.slug, p.slug, r.slug`).all());
}

export function findRepoByRoot(reg: Registry, root: string): RepoEntry | null {
  const row = reg.db.query<Omit<RepoEntry, "present">, [string]>(`${REPO_SELECT} WHERE r.root = ?`).get(resolve(root));
  return row ? withPresence([row])[0]! : null;
}

/** By `workspace/project/repo`, `project/repo`, repo slug or absolute root — first match wins. */
export function findRepo(reg: Registry, ref: string, workspaceId?: number): RepoEntry | null {
  const byRoot = findRepoByRoot(reg, ref);
  if (byRoot) return byRoot;
  const all = listRepos(reg, workspaceId === undefined ? {} : { workspaceId });
  const parts = ref.split("/");
  return (
    all.find((r) => `${r.workspace}/${r.project}/${r.slug}` === ref) ??
    all.find((r) => `${r.project}/${r.slug}` === ref) ??
    all.find((r) => r.slug === ref) ??
    (parts.length > 1 ? (all.find((r) => r.slug === parts[parts.length - 1]) ?? null) : null)
  );
}

export interface AddRepoInput {
  root: string;
  workspace?: string;
  project?: string;
  name?: string;
  slug?: string;
  remote?: string;
  defaultBranch?: string;
}

/** Register a repository; re-adding the same root moves it to the given project instead of duplicating. */
export function addRepo(reg: Registry, input: AddRepoInput): RepoEntry {
  const root = resolve(input.root);
  const ws = input.workspace ? ensureWorkspace(reg, input.workspace) : activeWorkspace(reg);
  const project = ensureProject(reg, ws.id, input.project ?? DEFAULT_WORKSPACE);
  const existing = findRepoByRoot(reg, root);
  if (existing) {
    reg.db.query("UPDATE repos SET project_id = ?, slug = ?, name = ?, remote = ?, default_branch = ? WHERE id = ?").run(
      project.id,
      input.slug ?? existing.slug,
      input.name ?? existing.name,
      input.remote ?? existing.remote,
      input.defaultBranch ?? existing.defaultBranch,
      existing.id,
    );
    return findRepoByRoot(reg, root)!;
  }
  // Two repositories may share a basename (a fork beside its original, `landing-page` twice in
  // one project): the slug is unique per project, so the later one takes the next suffix rather
  // than failing the whole scan.
  const taken = (slug: string) => !!reg.db.query<{ n: number }, [number, string]>("SELECT 1 AS n FROM repos WHERE project_id = ? AND slug = ?").get(project.id, slug);
  let slug = slugify(input.slug ?? input.name ?? basename(root));
  if (taken(slug)) {
    let n = 2;
    while (taken((slug = `${slugify(input.slug ?? input.name ?? basename(root))}-${n}`))) n++;
  }
  reg.db
    .query("INSERT INTO repos (project_id, slug, name, root, remote, default_branch, added_ts) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(project.id, slug, input.name ?? slug, root, input.remote ?? "", input.defaultBranch ?? "main", now());
  return findRepoByRoot(reg, root)!;
}

export function removeRepo(reg: Registry, ref: string): RepoEntry | null {
  const repo = findRepo(reg, ref);
  if (!repo) return null;
  reg.db.query("DELETE FROM repos WHERE id = ?").run(repo.id);
  return repo;
}

/** Replace the package names a repository publishes. */
export function setRepoPackages(reg: Registry, repoId: number, packages: { name: string; path: string }[]): void {
  reg.db.transaction(() => {
    reg.db.query("DELETE FROM repo_packages WHERE repo_id = ?").run(repoId);
    const ins = reg.db.query("INSERT OR REPLACE INTO repo_packages (repo_id, name, path) VALUES (?, ?, ?)");
    for (const p of packages) if (p.name) ins.run(repoId, p.name, p.path);
  })();
}

export function repoPackages(reg: Registry, repoId?: number): { repoId: number; name: string; path: string }[] {
  return repoId === undefined
    ? reg.db.query<{ repoId: number; name: string; path: string }, []>("SELECT repo_id AS repoId, name, path FROM repo_packages ORDER BY name").all()
    : reg.db.query<{ repoId: number; name: string; path: string }, [number]>("SELECT repo_id AS repoId, name, path FROM repo_packages WHERE repo_id = ? ORDER BY name").all(repoId);
}

/** Replace the outgoing links of one repository. */
export function setRepoLinks(reg: Registry, fromRepo: number, links: { toRepo: number; package: string; files: string[] }[]): void {
  reg.db.transaction(() => {
    reg.db.query("DELETE FROM links WHERE from_repo = ?").run(fromRepo);
    const ins = reg.db.query("INSERT OR REPLACE INTO links (from_repo, to_repo, package, files, count) VALUES (?, ?, ?, ?, ?)");
    for (const l of links) ins.run(fromRepo, l.toRepo, l.package, l.files.join("\n"), l.files.length);
  })();
}

export function listLinks(reg: Registry, filter: { workspaceId?: number } = {}): LinkRow[] {
  const sql = `
    SELECT fr.slug AS fromRepo, tr.slug AS toRepo, l.package, l.files, l.count
    FROM links l
    JOIN repos fr ON fr.id = l.from_repo
    JOIN repos tr ON tr.id = l.to_repo
    JOIN projects fp ON fp.id = fr.project_id
    ${filter.workspaceId === undefined ? "" : "WHERE fp.workspace_id = ?"}
    ORDER BY fromRepo, toRepo, l.package`;
  const rows =
    filter.workspaceId === undefined
      ? reg.db.query<{ fromRepo: string; toRepo: string; package: string; files: string; count: number }, []>(sql).all()
      : reg.db.query<{ fromRepo: string; toRepo: string; package: string; files: string; count: number }, [number]>(sql).all(filter.workspaceId);
  return rows.map((r) => ({ ...r, files: r.files ? r.files.split("\n") : [] }));
}

/** Repositories that import a package published by `repoId` — a change's downstream. */
export function consumersOf(reg: Registry, repoId: number): LinkRow[] {
  return reg.db
    .query<{ fromRepo: string; toRepo: string; package: string; files: string; count: number }, [number]>(
      `SELECT fr.slug AS fromRepo, tr.slug AS toRepo, l.package, l.files, l.count
       FROM links l JOIN repos fr ON fr.id = l.from_repo JOIN repos tr ON tr.id = l.to_repo
       WHERE l.to_repo = ? ORDER BY fromRepo, l.package`,
    )
    .all(repoId)
    .map((r) => ({ ...r, files: r.files ? r.files.split("\n") : [] }));
}
