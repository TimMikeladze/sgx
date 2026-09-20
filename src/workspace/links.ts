/**
 * Cross-repo dependency links. A repository *publishes* the package names in its manifests (the
 * `packages` table the flavor pass fills) and *consumes* the import sources that did not resolve
 * to a file inside it. A consumed source that equals, or is a subpath of, another repository's
 * published name is a link. Package-name matching is exact: there is no confidence to model.
 */
import { openGraph, type Graph } from "../db/graph.ts";
import { listRepos, repoPackages, setRepoLinks, setRepoPackages, type Registry, type RepoEntry } from "./registry.ts";

export interface PublishedPackage {
  name: string;
  path: string;
}

/** Package names this repository publishes, from its manifests. */
export function publishedPackages(graph: Graph): PublishedPackage[] {
  return graph
    .stmt<{ name: string | null; root: string }, []>("SELECT name, root FROM packages WHERE name IS NOT NULL AND name != '' ORDER BY root")
    .all()
    .map((r) => ({ name: r.name!, path: r.root }));
}

/** Import sources that resolved to nothing inside this repository, with the files that wrote them. */
export function externalImports(graph: Graph): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const row of graph
    .stmt<{ path: string; source: string }, []>(
      "SELECT DISTINCT f.path, i.source FROM imports i JOIN files f ON f.id = i.file_id WHERE i.target_file_id IS NULL AND i.source != '' ORDER BY i.source, f.path",
    )
    .all()) {
    const list = out.get(row.source);
    if (list) list.push(row.path);
    else out.set(row.source, [row.path]);
  }
  return out;
}

/** `@acme/ui` matches an import of `@acme/ui` or `@acme/ui/button`, never `@acme/ui-kit`. */
export const matchesPackage = (source: string, name: string): boolean => source === name || source.startsWith(`${name}/`);

export interface RefreshResult {
  repos: number;
  packages: number;
  links: number;
}

/**
 * Re-derive every repository's published packages and outgoing links for one workspace. Repos whose
 * root has gone are skipped, not removed: a missing checkout is usually a clone away.
 */
export function refreshLinks(reg: Registry, workspaceId?: number): RefreshResult {
  const repos = listRepos(reg, workspaceId === undefined ? {} : { workspaceId }).filter((r) => r.present);
  const consumed = new Map<number, Map<string, string[]>>();
  let packages = 0;
  for (const repo of repos) {
    const graph = openGraph(repo.root);
    try {
      const published = publishedPackages(graph);
      setRepoPackages(reg, repo.id, published);
      packages += published.length;
      consumed.set(repo.id, externalImports(graph));
    } finally {
      graph.close();
    }
  }
  const owners = repoPackages(reg).filter((p) => repos.some((r) => r.id === p.repoId));
  let links = 0;
  for (const repo of repos) {
    const imports = consumed.get(repo.id) ?? new Map<string, string[]>();
    const byTarget = new Map<string, { toRepo: number; package: string; files: string[] }>();
    for (const [source, files] of imports) {
      for (const owner of owners) {
        if (owner.repoId === repo.id || !matchesPackage(source, owner.name)) continue;
        const key = `${owner.repoId}\0${owner.name}`;
        const entry = byTarget.get(key) ?? { toRepo: owner.repoId, package: owner.name, files: [] };
        for (const f of files) if (!entry.files.includes(f)) entry.files.push(f);
        byTarget.set(key, entry);
      }
    }
    const list = [...byTarget.values()];
    setRepoLinks(reg, repo.id, list);
    links += list.length;
  }
  return { repos: repos.length, packages, links };
}

/** Packages `repo` publishes that some other repository imports, with the importers. */
export function downstreamOf(reg: Registry, repo: RepoEntry): { repo: string; package: string; files: string[] }[] {
  return reg.db
    .query<{ repo: string; package: string; files: string }, [number]>(
      `SELECT fr.slug AS repo, l.package, l.files FROM links l JOIN repos fr ON fr.id = l.from_repo WHERE l.to_repo = ? ORDER BY repo, l.package`,
    )
    .all(repo.id)
    .map((r) => ({ repo: r.repo, package: r.package, files: r.files ? r.files.split("\n") : [] }));
}
