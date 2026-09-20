/**
 * Scope resolution: one place that turns `--repo/--project/--workspace/--all` into the list of
 * repositories a command runs over. With no flag the scope is the repository containing the cwd,
 * registered or not, so every v0.1 command behaves exactly as it did.
 */
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import {
  activeWorkspace, findRepo, findRepoByRoot, listProjects, listRepos, MEMORY_REGISTRY, openRegistry,
  openRegistryIfExists, slugify, type Registry, type RepoEntry,
} from "./registry.ts";

export interface ScopeSelector {
  repo?: string;
  project?: string;
  workspace?: string;
  all?: boolean;
}

export interface RepoTarget {
  /** Registry id, or null for the cwd's repository when it is not registered. */
  id: number | null;
  slug: string;
  name: string;
  root: string;
  project: string;
  workspace: string;
  registered: boolean;
  present: boolean;
}

export interface Scope {
  workspace: string;
  targets: RepoTarget[];
  /** True when the scope is one repository — the v0.1 path. */
  single: boolean;
  registry: Registry;
  close(): void;
}

export class ScopeError extends Error {}

/**
 * A scope flag needs the real registry. Without one, an existing registry still says whether the
 * cwd's repository is registered — but sgx does not create it as a side effect of an ordinary run.
 */
export function defaultRegistry(sel: ScopeSelector): Registry {
  if (sel.repo || sel.project || sel.workspace || sel.all) return openRegistry();
  return openRegistryIfExists() ?? openRegistry(MEMORY_REGISTRY);
}

const fromEntry = (e: RepoEntry): RepoTarget => ({
  id: e.id,
  slug: e.slug,
  name: e.name,
  root: e.root,
  project: e.project,
  workspace: e.workspace,
  registered: true,
  present: e.present,
});

/** The cwd's repository as a target, using its registry entry when it has one. */
export function targetForRoot(reg: Registry, root: string): RepoTarget {
  const abs = resolve(root);
  const found = findRepoByRoot(reg, abs);
  if (found) return fromEntry(found);
  const name = basename(abs) || "repo";
  return { id: null, slug: slugify(name), name, root: abs, project: "-", workspace: "-", registered: false, present: existsSync(abs) };
}

/**
 * Resolve a selector against the registry. Throws `ScopeError` with a message meant for the
 * terminal when a named workspace, project or repository does not exist.
 */
export function resolveScope(root: string, sel: ScopeSelector = {}, reg: Registry = defaultRegistry(sel)): Scope {
  const close = () => reg.close();
  const workspace = sel.workspace
    ? (() => {
        const w = reg.db.query<{ id: number; slug: string }, [string]>("SELECT id, slug FROM workspaces WHERE slug = ?").get(slugify(sel.workspace));
        if (!w) throw new ScopeError(`no workspace '${sel.workspace}' (sgx workspace add ${sel.workspace})`);
        return w;
      })()
    : activeWorkspace(reg);

  if (sel.repo) {
    const entry = findRepo(reg, sel.repo, sel.workspace ? workspace.id : undefined);
    if (!entry) {
      const asPath = resolve(sel.repo);
      if (existsSync(join(asPath, ".git"))) return { workspace: workspace.slug, targets: [targetForRoot(reg, asPath)], single: true, registry: reg, close };
      throw new ScopeError(`no repository '${sel.repo}' in the registry (sgx repo add <path>)`);
    }
    return { workspace: entry.workspace, targets: [fromEntry(entry)], single: true, registry: reg, close };
  }

  if (sel.project) {
    const project = listProjects(reg, workspace.id).find((p) => p.slug === slugify(sel.project!));
    if (!project) throw new ScopeError(`no project '${sel.project}' in workspace '${workspace.slug}'`);
    const targets = listRepos(reg, { projectId: project.id }).map(fromEntry);
    if (targets.length === 0) throw new ScopeError(`project '${project.slug}' has no repositories`);
    return { workspace: workspace.slug, targets, single: targets.length === 1, registry: reg, close };
  }

  if (sel.all || sel.workspace) {
    const targets = listRepos(reg, { workspaceId: workspace.id }).map(fromEntry);
    if (targets.length === 0) throw new ScopeError(`workspace '${workspace.slug}' has no repositories (sgx repo add <path>)`);
    return { workspace: workspace.slug, targets, single: targets.length === 1, registry: reg, close };
  }

  return { workspace: workspace.slug, targets: [targetForRoot(reg, root)], single: true, registry: reg, close };
}

export interface OpenRepo extends RepoTarget {
  graph: Graph;
}

export interface OpenScope {
  workspace: string;
  repos: OpenRepo[];
  single: boolean;
  registry: Registry;
  close(): void;
}

/** Open every present repository in the scope. Missing checkouts are skipped, never fatal. */
export function openScope(scope: Scope): OpenScope {
  const repos: OpenRepo[] = [];
  for (const t of scope.targets) {
    if (!t.present) continue;
    repos.push({ ...t, graph: openGraph(t.root) });
  }
  return {
    workspace: scope.workspace,
    repos,
    single: scope.single,
    registry: scope.registry,
    close() {
      for (const r of repos) r.graph.close();
      scope.close();
    },
  };
}
