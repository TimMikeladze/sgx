import { existsSync } from "node:fs";
import { PULSE_FRAMES, spinner } from "../render/term.ts";
import { basename, join, resolve } from "node:path";
import type { CliContext, Command } from "../cli.ts";
import { git } from "../git/git.ts";
import { parseRemoteUrl } from "../git/refs.ts";
import { parseFlags } from "../index/cli.ts";
import { workspaceOverview, type WorkspaceOverview } from "./federate.ts";
import { refreshLinks } from "./links.ts";
import {
  activeWorkspace, addRepo, ensureProject, ensureWorkspace, listProjects, listRepos, listWorkspaces,
  openRegistry, removeProject, removeRepo, removeWorkspace, setActiveWorkspace, slugify, findWorkspace, type Registry,
} from "./registry.ts";
import { scanRepos } from "./scan.ts";
import { openScope, resolveScope, ScopeError, type OpenScope, type ScopeSelector } from "./scope.ts";

/** Whether the command line asked for anything other than the repository containing the cwd. */
export const hasScope = (sel: ScopeSelector): boolean => Boolean(sel.repo || sel.project || sel.workspace || sel.all);

/** Open the scope, run `fn`, always close. Scope errors print and exit 2. */
export async function withScope<T>(ctx: CliContext, fn: (scope: OpenScope) => Promise<T> | T): Promise<T | number> {
  let scope;
  try {
    scope = resolveScope(ctx.root, ctx.scope);
  } catch (err) {
    if (err instanceof ScopeError) {
      console.error(`sgx: ${err.message}`);
      return 2;
    }
    throw err;
  }
  const open = openScope(scope);
  try {
    return await fn(open);
  } finally {
    open.close();
  }
}

/** `origin`'s URL and the checked-out branch, for a repository being registered. */
async function repoFacts(root: string): Promise<{ remote: string; defaultBranch: string }> {
  const [remote, branch] = await Promise.all([
    git(root, ["remote", "get-url", "origin"]),
    git(root, ["symbolic-ref", "--short", "-q", "HEAD"]),
  ]);
  return { remote: remote.code === 0 ? remote.stdout.trim() : "", defaultBranch: branch.code === 0 ? branch.stdout.trim() : "main" };
}

const n = (x: number) => x.toLocaleString("en-US");

export function renderWorkspace(o: WorkspaceOverview): string {
  const lines = [
    `workspace ${o.workspace} · ${o.projects.length} project${o.projects.length === 1 ? "" : "s"} · ${o.repos.length} repositories · ${n(o.totals.files)} files · ${n(o.totals.symbols)} symbols · ${n(o.totals.edges)} edges`,
    "",
  ];
  const byProject = new Map<string, typeof o.repos>();
  for (const r of o.repos) byProject.set(r.project, [...(byProject.get(r.project) ?? []), r]);
  for (const [project, repos] of [...byProject].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    lines.push(`${project}/`);
    for (const r of repos) {
      const state = !r.present ? "missing" : `epoch ${r.epoch}`;
      lines.push(`  ${r.repo.padEnd(20)} ${String(n(r.files)).padStart(6)} files ${String(n(r.symbols)).padStart(7)} symbols  ${(r.branch ?? "—").padEnd(14)} ${state}`);
      if (r.packages.length > 0) lines.push(`  ${" ".repeat(20)} publishes ${r.packages.slice(0, 4).join(", ")}${r.packages.length > 4 ? ` +${r.packages.length - 4}` : ""}`);
    }
  }
  if (o.shared.length > 0) {
    lines.push("", "shared concepts");
    for (const c of o.shared.slice(0, 8)) lines.push(`  ${c.concept.padEnd(16)} ${String(c.symbols).padStart(5)} symbols  ${c.repos.join(", ")}`);
  }
  if (o.links.length > 0) {
    lines.push("", "cross-repo imports");
    for (const l of o.links) lines.push(`  ${l.fromRepo} → ${l.toRepo}  ${l.package}  ${l.count} file${l.count === 1 ? "" : "s"}`);
  } else lines.push("", "cross-repo imports: none found (sgx repo link)");
  return lines.join("\n");
}

function workspaceList(reg: Registry, ctx: CliContext): number {
  const active = activeWorkspace(reg);
  const rows = listWorkspaces(reg).map((w) => ({
    slug: w.slug,
    name: w.name,
    active: w.slug === active.slug,
    projects: listProjects(reg, w.id).length,
    repos: listRepos(reg, { workspaceId: w.id }).length,
  }));
  if (ctx.json) ctx.out(JSON.stringify({ active: active.slug, workspaces: rows }));
  else if (rows.length === 0) ctx.out("no workspaces yet · sgx workspace add <name>");
  else ctx.out(rows.map((w) => `${w.active ? "*" : " "} ${w.slug.padEnd(20)} ${w.projects} projects · ${w.repos} repositories`).join("\n"));
  return 0;
}

export const workspaceCommand: Command = {
  summary: "workspaces: list, add, use, remove, show",
  owner: "T16",
  async run(ctx) {
    const flags = parseFlags(ctx.args, ["--name"]);
    const sub = flags.positional[0] ?? "list";
    const arg = flags.positional[1];
    // `show` reads every repository in the workspace, so it goes through the scope resolver instead.
    if (sub === "show") {
      return withScope({ ...ctx, scope: { ...ctx.scope, all: true, workspace: arg ?? ctx.scope.workspace } }, (scope) => {
        const o = workspaceOverview(scope);
        ctx.out(ctx.json ? JSON.stringify(o) : renderWorkspace(o));
        return 0;
      });
    }
    const reg = openRegistry();
    try {
      switch (sub) {
        case "list":
          return workspaceList(reg, ctx);
        case "add": {
          if (!arg) {
            console.error("sgx workspace add: needs a name");
            return 2;
          }
          const ws = ensureWorkspace(reg, arg, flags.values.get("--name"));
          setActiveWorkspace(reg, ws.slug);
          ctx.out(ctx.json ? JSON.stringify(ws) : `workspace ${ws.slug} · active`);
          return 0;
        }
        case "use": {
          if (!arg) {
            console.error("sgx workspace use: needs a name");
            return 2;
          }
          // `add` creates; `use` only switches, so a typo cannot quietly leave an empty workspace active.
          if (!findWorkspace(reg, slugify(arg))) {
            console.error(`sgx workspace use: no workspace '${arg}' — \`sgx workspace add ${arg}\` creates it`);
            return 1;
          }
          const ws = setActiveWorkspace(reg, arg);
          ctx.out(ctx.json ? JSON.stringify(ws) : `workspace ${ws.slug} · active`);
          return 0;
        }
        case "remove": {
          if (!arg) {
            console.error("sgx workspace remove: needs a name");
            return 2;
          }
          if (!removeWorkspace(reg, arg)) {
            console.error(`sgx workspace remove: no workspace '${arg}'`);
            return 1;
          }
          ctx.out(ctx.json ? JSON.stringify({ removed: slugify(arg) }) : `removed workspace ${slugify(arg)}`);
          return 0;
        }
        default:
          console.error(`sgx workspace: unknown subcommand '${sub}' (list, add, use, remove, show)`);
          return 2;
      }
    } finally {
      reg.close();
    }
  },
};

export const projectCommand: Command = {
  summary: "projects inside the active workspace: list, add, remove",
  owner: "T16",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--name", "--workspace"]);
    const sub = flags.positional[0] ?? "list";
    const arg = flags.positional[1];
    const reg = openRegistry();
    try {
      const ws = flags.values.has("--workspace") ? ensureWorkspace(reg, flags.values.get("--workspace")!) : activeWorkspace(reg);
      switch (sub) {
        case "list": {
          const rows = listProjects(reg, ws.id).map((p) => ({ ...p, repos: listRepos(reg, { projectId: p.id }).length }));
          if (ctx.json) ctx.out(JSON.stringify({ workspace: ws.slug, projects: rows }));
          else if (rows.length === 0) ctx.out(`workspace ${ws.slug}: no projects yet · sgx project add <name>`);
          else ctx.out(rows.map((p) => `  ${p.slug.padEnd(20)} ${p.repos} repositories`).join("\n"));
          return 0;
        }
        case "add": {
          if (!arg) {
            console.error("sgx project add: needs a name");
            return 2;
          }
          const p = ensureProject(reg, ws.id, arg, flags.values.get("--name"));
          ctx.out(ctx.json ? JSON.stringify(p) : `project ${ws.slug}/${p.slug}`);
          return 0;
        }
        case "remove": {
          if (!arg) {
            console.error("sgx project remove: needs a name");
            return 2;
          }
          if (!removeProject(reg, ws.id, arg)) {
            console.error(`sgx project remove: no project '${arg}' in workspace '${ws.slug}'`);
            return 1;
          }
          ctx.out(ctx.json ? JSON.stringify({ removed: slugify(arg) }) : `removed project ${ws.slug}/${slugify(arg)}`);
          return 0;
        }
        default:
          console.error(`sgx project: unknown subcommand '${sub}' (list, add, remove)`);
          return 2;
      }
    } finally {
      reg.close();
    }
  },
};

export const repoCommand: Command = {
  summary: "repositories: list, add, scan, remove, link",
  owner: "T16",
  async run(ctx) {
    const flags = parseFlags(ctx.args, ["--project", "--workspace", "--name", "--depth"]);
    const sub = flags.positional[0] ?? "list";
    const reg = openRegistry();
    try {
      const ws = flags.values.has("--workspace") ? ensureWorkspace(reg, flags.values.get("--workspace")!) : activeWorkspace(reg);
      const project = flags.values.get("--project");
      switch (sub) {
        case "list": {
          const rows = listRepos(reg, { workspaceId: ws.id });
          if (ctx.json) ctx.out(JSON.stringify({ workspace: ws.slug, repos: rows }));
          else if (rows.length === 0) ctx.out(`workspace ${ws.slug}: no repositories yet · sgx repo add <path>`);
          else ctx.out(rows.map((r) => `  ${`${r.project}/${r.slug}`.padEnd(30)} ${r.present ? " " : "!"} ${r.root}${r.remote ? `  ${r.remote}` : ""}`).join("\n"));
          return 0;
        }
        case "add": {
          const paths = flags.positional.slice(1).map((p) => resolve(p));
          if (paths.length === 0) paths.push(ctx.root);
          const added = [];
          for (const root of paths) {
            if (!existsSync(join(root, ".git"))) {
              console.error(`sgx repo add: '${root}' is not a git repository`);
              return 1;
            }
            const facts = await repoFacts(root);
            const parsed = parseRemoteUrl(facts.remote);
            added.push(
              addRepo(reg, {
                root,
                workspace: ws.slug,
                project: project ?? parsed.owner ?? "default",
                name: flags.values.get("--name") ?? parsed.repo ?? basename(root),
                slug: flags.values.get("--name") ?? parsed.repo ?? basename(root),
                remote: facts.remote,
                defaultBranch: facts.defaultBranch,
              }),
            );
          }
          ctx.out(ctx.json ? JSON.stringify({ added }) : added.map((r) => `added ${r.workspace}/${r.project}/${r.slug} · ${r.root}`).join("\n"));
          return 0;
        }
        case "scan": {
          const dir = flags.positional[1] ?? process.cwd();
          const depth = flags.values.has("--depth") ? Number(flags.values.get("--depth")) : 3;
          if (!Number.isFinite(depth) || depth < 0) {
            console.error("sgx repo scan: --depth needs a number");
            return 2;
          }
          const roots = scanRepos(dir, depth);
          const added = [];
          const scanning = spinner(`reading ${roots.length} ${roots.length === 1 ? "repository" : "repositories"}`, { frames: PULSE_FRAMES });
          for (const root of roots) {
            scanning.label(`reading ${basename(root)}`);
            const facts = await repoFacts(root);
            const parsed = parseRemoteUrl(facts.remote);
            added.push(
              addRepo(reg, {
                root,
                workspace: ws.slug,
                project: project ?? parsed.owner ?? "default",
                name: parsed.repo || basename(root),
                slug: parsed.repo || basename(root),
                remote: facts.remote,
                defaultBranch: facts.defaultBranch,
              }),
            );
          }
          scanning.stop();
          ctx.out(
            ctx.json
              ? JSON.stringify({ scanned: dir, added })
              : added.length === 0
                ? `no git repositories under ${dir}`
                : `${added.length} repositories into ${ws.slug}\n${added.map((r) => `  ${r.project}/${r.slug}  ${r.root}`).join("\n")}`,
          );
          return 0;
        }
        case "remove": {
          const ref = flags.positional[1];
          if (!ref) {
            console.error("sgx repo remove: needs a repository");
            return 2;
          }
          const gone = removeRepo(reg, ref);
          if (!gone) {
            console.error(`sgx repo remove: no repository '${ref}'`);
            return 1;
          }
          ctx.out(ctx.json ? JSON.stringify({ removed: gone.slug }) : `removed ${gone.project}/${gone.slug}`);
          return 0;
        }
        case "link": {
          const r = refreshLinks(reg, ws.id);
          ctx.out(ctx.json ? JSON.stringify(r) : `${r.repos} repositories · ${r.packages} published packages · ${r.links} cross-repo links`);
          return 0;
        }
        default:
          console.error(`sgx repo: unknown subcommand '${sub}' (list, add, scan, remove, link)`);
          return 2;
      }
    } finally {
      reg.close();
    }
  },
};
