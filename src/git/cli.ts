import { isAbsolute, relative, resolve, sep } from "node:path";
import type { CliContext, Command } from "../cli.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import {
  commitDetail, fileOwners, matchCommits, gitOverview, listAuthors, listBranches, listCommits, listRemotes,
  renderAuthors, renderBranches, renderLog, renderOwners, renderRemotes, renderStatus,
} from "./query.ts";

/**
 * A path as the history tables store it: relative to the repo root with `/` separators. Accepts
 * `./x`, an absolute path, or a path relative to a subdirectory the command runs from.
 */
export function repoPath(root: string, path: string, cwd = process.cwd()): string {
  const rel = relative(root, resolve(cwd, path)).split(sep).join("/");
  return rel === "" || rel.startsWith("../") || isAbsolute(rel) ? path : rel;
}

const SUBS = ["status", "log", "show", "authors", "branches", "remotes", "owners"] as const;
type Sub = (typeof SUBS)[number];

export const gitCommand: Command = {
  summary: "git history: status, log, show, authors, branches, remotes, owners",
  owner: "T15",
  run(ctx: CliContext) {
    const flags = parseFlags(ctx.args, ["--limit", "--path", "--author"]);
    const sub = (flags.positional[0] ?? "status") as Sub;
    if (!SUBS.includes(sub)) {
      console.error(`sgx git: unknown subcommand '${sub}' (${SUBS.join(", ")})`);
      return 2;
    }
    const rawLimit = flags.values.get("--limit");
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      console.error("sgx git: --limit needs an integer >= 1");
      return 2;
    }
    return withFreshGraph(ctx, async (graph) => {
      const emit = (data: unknown, text: string) => ctx.out(ctx.json ? JSON.stringify(data) : text);
      switch (sub) {
        case "status": {
          const o = await gitOverview(graph);
          emit(o, renderStatus(o));
          return 0;
        }
        case "log": {
          const rawPath = flags.values.get("--path");
          const rows = listCommits(graph, { limit: limit ?? 30, path: rawPath && repoPath(graph.root, rawPath), author: flags.values.get("--author") });
          emit({ commits: rows }, renderLog(rows));
          return 0;
        }
        case "show": {
          const sha = flags.positional[1];
          if (!sha) {
            console.error("sgx git show: needs a commit sha");
            return 2;
          }
          if (!/^[0-9a-f]{4,40}$/i.test(sha.trim())) {
            console.error(`sgx git show: '${sha}' is not a sha (4 to 40 hex characters)`);
            return 2;
          }
          const matches = matchCommits(graph, sha);
          if (matches.length > 1) {
            console.error(`sgx git show: '${sha}' is ambiguous: ${matches.map((m) => m.slice(0, 10)).join(", ")}${matches.length >= 5 ? ", …" : ""}`);
            return 1;
          }
          const c = commitDetail(graph, sha);
          if (!c) {
            console.error(`sgx git show: no mined commit matches '${sha}'`);
            return 1;
          }
          emit(c, [
            `${c.sha.slice(0, 7)} ${c.subject}`,
            `${c.authorName} <${c.authorEmail}> · ${new Date(c.authorTs * 1000).toISOString().slice(0, 16).replace("T", " ")} · +${c.insertions}/-${c.deletions}`,
            ...(c.body ? ["", c.body] : []),
            "",
            ...c.changed.map((f) => `  ${f.status} ${f.path}  +${f.insertions}/-${f.deletions}`),
          ].join("\n"));
          return 0;
        }
        case "authors": {
          const rows = listAuthors(graph, limit ?? 30);
          emit({ authors: rows }, renderAuthors(rows));
          return 0;
        }
        case "branches": {
          const rows = listBranches(graph);
          emit({ branches: rows }, renderBranches(rows));
          return 0;
        }
        case "remotes": {
          const rows = listRemotes(graph);
          emit({ remotes: rows }, renderRemotes(rows));
          return 0;
        }
        case "owners": {
          const rawPath = flags.values.get("--path") ?? flags.positional[1];
          if (!rawPath) {
            console.error("sgx git owners: needs a file path");
            return 2;
          }
          const path = repoPath(graph.root, rawPath);
          const rows = fileOwners(graph, path);
          emit({ path, owners: rows }, renderOwners(path, rows));
          return 0;
        }
      }
    });
  },
};
