/**
 * The commits a bisect can search, and how to test one.
 *
 * `git bisect` searches every commit in a range. sgx knows which files could possibly explain the
 * symptom, so the range is filtered to the commits that touched them before the search starts:
 * `O(log k)` probes over relevant commits instead of `O(log n)` over all of them, and each probe
 * runs only the test that covers the symptom rather than a suite.
 *
 * Ordering is git's — first-parent, oldest first — not the graph's timestamps, because a rebase
 * makes author time a lie and a bisect that searches the wrong order finds the wrong commit.
 */
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { git, gitOk } from "../git/git.ts";
import type { Probe } from "./bisect.ts";
import type { ProbeRun, ProbeRunner } from "./hunt.ts";
import { commandFor, type ProbeCommands } from "./runner.ts";
import { unshimmed } from "../claude/shims.ts";

/** Commits a checkout-and-test probe is quite reliable about, unlike a test file's coverage. */
export const COMMIT_RATES = { miss: 0.05, flake: 0.02 };
export const DEFAULT_RANGE = 200;

export interface CommitCandidate {
  sha: string;
  short: string;
  subject: string;
  author: string;
  ts: number;
  /** Files this commit touched that are also candidate files. */
  files: string[];
  insertions: number;
  deletions: number;
}

/**
 * Commits since `ref` that touched any of `paths`, oldest first, first-parent only.
 * Without paths, every commit in the range.
 */
export async function commitRange(
  graph: Graph,
  root: string,
  ref: string,
  paths: readonly string[],
  limit = DEFAULT_RANGE,
): Promise<CommitCandidate[]> {
  const args = ["rev-list", "--first-parent", "--reverse", `--max-count=${limit}`, `${ref}..HEAD`];
  if (paths.length > 0) args.push("--", ...paths);
  const listed = await git(root, args);
  if (listed.code !== 0) return [];
  const shas = listed.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  if (shas.length === 0) return [];

  const rows = new Map(
    graph
      .stmt<{ sha: string; subject: string; author_name: string; author_ts: number; insertions: number; deletions: number }, [string]>(
        "SELECT sha, subject, author_name, author_ts, insertions, deletions FROM commits WHERE sha IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(shas))
      .map((r) => [r.sha, r] as const),
  );
  const touched = new Map<string, string[]>();
  if (paths.length > 0) {
    for (const row of graph
      .stmt<{ sha: string; path: string }, [string, string]>(
        `SELECT sha, path FROM commit_files WHERE sha IN (SELECT value FROM json_each(?)) AND path IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(shas), JSON.stringify(paths))) {
      (touched.get(row.sha) ?? touched.set(row.sha, []).get(row.sha)!).push(row.path);
    }
  }

  const out: CommitCandidate[] = [];
  for (const sha of shas) {
    const row = rows.get(sha);
    // A commit the graph has not mined yet is still a commit git can check out.
    const meta = row ?? (await showCommit(root, sha));
    out.push({
      sha,
      short: sha.slice(0, 8),
      subject: meta.subject,
      author: meta.author_name,
      ts: meta.author_ts,
      files: touched.get(sha) ?? [],
      insertions: meta.insertions,
      deletions: meta.deletions,
    });
  }
  return out;
}

async function showCommit(root: string, sha: string): Promise<{ subject: string; author_name: string; author_ts: number; insertions: number; deletions: number }> {
  const r = await git(root, ["show", "-s", "--format=%s%x00%an%x00%at", sha]);
  const [subject = "", author = "", ts = "0"] = r.stdout.trim().split("\0");
  return { subject, author_name: author, author_ts: Number(ts) * 1000, insertions: 0, deletions: 0 };
}

/**
 * One probe per commit. Testing commit `i` and reproducing the symptom means the change was
 * already in by `i`, which implicates every commit up to and including it — so that prefix is what
 * the probe covers, and the ordinary Bayes update in `bisect.ts` turns into a bisect over history.
 */
export function commitProbes(commits: readonly CommitCandidate[]): Probe[] {
  return commits.map((c, i) => ({
    id: `commit:${c.short}`,
    kind: "commit" as const,
    file: c.sha,
    covers: commits.slice(0, i + 1).map((x) => x.sha),
    // A checkout costs the same wherever it lands; ties break on order instead.
    cost: 1,
  }));
}

/** The belief keyed the way `commitProbes` covers it. */
export const commitWeights = (commits: readonly CommitCandidate[], weight: (c: CommitCandidate, i: number) => number): Record<string, number> =>
  Object.fromEntries(commits.map((c, i) => [c.sha, weight(c, i)]));

export interface CommitRunnerOptions {
  /** The test file to run at each commit, and optionally one case in it. */
  file: string;
  test?: string;
  timeoutMs?: number;
  /** Directories to link into each worktree rather than reinstall, such as `node_modules`. */
  link?: string[];
}

/**
 * Check a commit out into its own worktree and run the failing test there. The repository's own
 * working tree is never touched: a bisect must not disturb the work that found the bug.
 */
export function makeCommitRunner(root: string, commands: ProbeCommands, opts: CommitRunnerOptions): ProbeRunner {
  const link = opts.link ?? ["node_modules"];
  return async (probe: Probe): Promise<ProbeRun> => {
    const sha = probe.file;
    const started = performance.now();
    const base = (detail: string, usable: boolean): ProbeRun => ({
      probe: probe.id,
      kind: probe.kind,
      command: `git worktree ${sha.slice(0, 8)}`,
      source: "run",
      failed: false,
      exitCode: 0,
      ms: performance.now() - started,
      covers: probe.covers,
      detail,
      usable,
    });

    // A test that did not exist yet cannot say anything about that commit.
    const present = await git(root, ["cat-file", "-e", `${sha}:${opts.file}`]);
    if (present.code !== 0) return base(`${opts.file} does not exist at ${sha.slice(0, 8)}`, false);

    const dir = await mkdtemp(join(tmpdir(), "sgx-bisect-"));
    try {
      const added = await git(root, ["worktree", "add", "--detach", "--quiet", dir, sha]);
      if (added.code !== 0) return base(`worktree failed: ${added.stderr.trim().slice(0, 120)}`, false);
      for (const name of link) {
        const from = join(root, name);
        if (existsSync(from)) await symlink(from, join(dir, name)).catch(() => {});
      }
      const template = probe.test && commands.case ? commands.case : commands.file;
      const args = commandFor(template, opts.file, opts.test);
      const child = Bun.spawn(args, { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...unshimmed(), CI: "1" } });
      const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? 180_000);
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      const exitCode = await child.exited;
      clearTimeout(timer);
      const last = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
      return {
        ...base((last(err) || last(out)).slice(0, 200), true),
        command: args.join(" "),
        failed: exitCode !== 0,
        exitCode,
        ms: performance.now() - started,
      };
    } finally {
      await git(root, ["worktree", "remove", "--force", dir]).catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      await gitOk(root, ["worktree", "prune"]).catch(() => {});
    }
  };
}
