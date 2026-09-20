import type { CliContext, Command } from "../cli.ts";
import { PULSE_FRAMES, withSpinner } from "../render/term.ts";
import { check } from "../analysis/check.ts";
import type { Graph } from "../db/graph.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { consumersOf, findRepoByRoot, openRegistryIfExists } from "../workspace/registry.ts";
import { GitHubApiError } from "./api.ts";
import { renderPullList, renderReview, reviewPull, type CrossRepoConsumer } from "./review.ts";
import { listIssues, listPulls, readRepo, type PullSummary, type SyncSummary } from "./store.ts";
import { ensureSynced, syncGithub } from "./sync.ts";
import { TokenError } from "./token.ts";
import type { GhIssue, GhPull } from "./types.ts";

const SUBS = ["sync", "prs", "pr", "issues", "review", "repo"] as const;
type Sub = (typeof SUBS)[number];

/** Repositories that import a package this one publishes; empty when the repo is not registered. */
function crossRepoConsumers(graph: Graph): CrossRepoConsumer[] {
  const reg = openRegistryIfExists();
  if (!reg) return [];
  try {
    const entry = findRepoByRoot(reg, graph.root);
    return entry ? consumersOf(reg, entry.id).map((l) => ({ repo: l.fromRepo, package: l.package, files: l.files })) : [];
  } finally {
    reg.close();
  }
}

const day = (ts: number) => (ts ? new Date(ts * 1000).toISOString().slice(0, 10) : "—");
const clock = (ts: number) => new Date(ts).toISOString().slice(0, 16).replace("T", " ");

function renderIssues(rows: GhIssue[]): string {
  if (rows.length === 0) return "no issues cached — run `sgx github sync`";
  return rows.map((i) => `${`#${i.number}`.padStart(5)} ${i.state.padEnd(6)} ${i.title.slice(0, 68).padEnd(68)} ${i.author.padEnd(14)} ${day(i.updatedTs)}`).join("\n");
}

export function renderSync(s: SyncSummary): string {
  const rate = s.rateLimit ? ` · ${s.rateLimit.remaining} API calls left until ${clock(s.rateLimit.resetTs * 1000)}` : "";
  const truncated = s.truncated.length > 0 ? `\nfile lists truncated at 100 by the API for #${s.truncated.join(", #")}` : "";
  return `${s.slug} · ${s.provider} · ${s.pulls} pull requests (${s.open} open) · ${s.issues} issues (${s.openIssues} open)${rate}${truncated}`;
}

/** Turn a provider failure into one actionable line rather than a stack. */
function reportError(err: Error): number {
  if (err instanceof TokenError || err instanceof GitHubApiError) {
    console.error(`sgx github: ${err.message}`);
    return 1;
  }
  throw err;
}

const stateOf = (flags: { bools: Set<string>; values: Map<string, string> }): GhPull["state"] | "all" => {
  const v = flags.values.get("--state") ?? (flags.bools.has("--all") ? "all" : "open");
  return v === "all" || v === "merged" || v === "closed" || v === "open" ? v : "open";
};

export const githubCommand: Command = {
  summary: "GitHub: sync, prs, pr, issues, review (--offline reads the cache)",
  owner: "T17",
  run(ctx: CliContext) {
    const flags = parseFlags(ctx.args, ["--limit", "--state", "--depth"]);
    const sub = (flags.positional[0] ?? "prs") as Sub;
    if (!SUBS.includes(sub)) {
      console.error(`sgx github: unknown subcommand '${sub}' (${SUBS.join(", ")})`);
      return 2;
    }
    const limit = flags.values.has("--limit") ? Number(flags.values.get("--limit")) : undefined;
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
      console.error("sgx github: --limit needs a positive number");
      return 2;
    }
    const offline = flags.bools.has("--offline");
    const number = Number(flags.positional[1]);
    return withFreshGraph(ctx, async (graph) => {
      const emit = (data: unknown, text: string) => ctx.out(ctx.json ? JSON.stringify(data) : text);

      /** Refresh a stale cache before a read; a failure warns and falls back to what is cached. */
      const refresh = async (): Promise<void> => {
        const r = await withSpinner("syncing GitHub", () => ensureSynced(graph, { offline, limit }));
        if (r.error) console.error(`sgx github: ${r.error.message} (showing the cache)`);
        if (r.skipped === "no-remote") console.error("sgx github: this repository has no GitHub remote");
      };
      const cacheNote = (): string => {
        const repo = readRepo(graph);
        return repo ? `\n· ${repo.slug} · ${repo.provider} · synced ${clock(repo.syncedTs)}` : "";
      };

      switch (sub) {
        case "sync": {
          try {
            const s = await withSpinner("syncing GitHub", () => syncGithub(graph, { limit }), { frames: PULSE_FRAMES });
            emit(s, renderSync(s));
            return 0;
          } catch (err) {
            return reportError(err as Error);
          }
        }
        case "repo": {
          await refresh();
          const r = readRepo(graph);
          if (!r) {
            console.error("sgx github: nothing cached — run `sgx github sync`");
            return 1;
          }
          emit(r, `${r.slug} · ${r.url}\n${r.description}\n${r.stars} stars · ${r.openIssues} open · default ${r.defaultBranch} · provider ${r.provider} · synced ${clock(r.syncedTs)}`);
          return 0;
        }
        case "prs": {
          await refresh();
          const rows: PullSummary[] = listPulls(graph, { state: stateOf(flags), limit: limit ?? 30 });
          emit({ pulls: rows }, renderPullList(rows) + cacheNote());
          return 0;
        }
        case "issues": {
          await refresh();
          const rows = listIssues(graph, { state: flags.values.get("--state") === "closed" ? "closed" : flags.bools.has("--all") ? "all" : "open", limit: limit ?? 30 });
          emit({ issues: rows }, renderIssues(rows) + cacheNote());
          return 0;
        }
        case "pr":
        case "review": {
          if (!Number.isInteger(number) || number < 1) {
            console.error(`sgx github ${sub}: needs a pull request number`);
            return 2;
          }
          await refresh();
          const depth = flags.values.has("--depth") ? Number(flags.values.get("--depth")) : 3;
          const r = reviewPull(graph, number, { depth, consumers: crossRepoConsumers(graph) });
          if (!r) {
            console.error(`sgx github ${sub}: no pull request #${number} in the cache — try \`sgx github sync\``);
            return 1;
          }
          if (sub === "pr") {
            emit(r, renderReview(r));
            return 0;
          }
          const findings = await withSpinner("checking every contract", () => check(graph, { mode: "all" }));
          const scoped = { ...findings, findings: findings.findings.filter((f) => r.indexed.includes(f.path)) };
          const text = [
            renderReview(r),
            "",
            scoped.findings.length === 0
              ? "check      clean on the changed files"
              : ["check", ...scoped.findings.map((f) => `  ${f.severity} ${f.rule} ${f.path}${f.line ? `:${f.line}` : ""} ${f.message}`)].join("\n"),
          ].join("\n");
          emit({ ...r, check: scoped }, text);
          return scoped.findings.some((f) => f.severity === "error") ? 1 : 0;
        }
      }
    });
  },
};
