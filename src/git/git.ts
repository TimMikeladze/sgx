/** Argument-array git helper. Never builds a shell string. */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitOptions {
  /** Extra environment on top of the process env. */
  env?: Record<string, string>;
  stdin?: string;
}

/** Run `git <args>` in `cwd`; never throws on a non-zero exit. */
export async function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...process.env, ...opts.env },
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** Like `git`, but throws with stderr on a non-zero exit and returns stdout. */
export async function gitOk(cwd: string, args: string[], opts: GitOptions = {}): Promise<string> {
  const r = await git(cwd, args, opts);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.code}): ${r.stderr.trim()}`);
  }
  return r.stdout;
}

/** Synchronous variant for short-lived commands (hooks). */
export function gitSync(cwd: string, args: string[], opts: GitOptions = {}): GitResult {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, ...opts.env },
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

/** Absolute path of the enclosing work tree, or undefined outside a repo. */
export async function gitToplevel(cwd: string): Promise<string | undefined> {
  const r = await git(cwd, ["rev-parse", "--show-toplevel"]);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/** Current HEAD commit sha, or undefined for a repo without commits. */
export async function gitHead(cwd: string): Promise<string | undefined> {
  const r = await git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * HEAD's sha by reading `.git`, falling back to `git rev-parse` when the layout is not the simple
 * one (a worktree's `.git` file, a packed ref, a sha that does not look like one). Every index run
 * asks for HEAD, and a subprocess spawn costs ~13 ms against ~0.05 ms for two file reads — which is
 * a third of the incremental-index budget spent on a question the filesystem can answer.
 */
export async function gitHeadFast(cwd: string): Promise<string | undefined> {
  try {
    const dir = join(cwd, ".git");
    if (!statSync(dir).isDirectory()) return gitHead(cwd);
    const head = readFileSync(join(dir, "HEAD"), "utf8").trim();
    if (SHA.test(head)) return head; // detached
    const ref = head.startsWith("ref: ") ? head.slice(5).trim() : "";
    if (!ref) return gitHead(cwd);
    const sha = readFileSync(join(dir, ref), "utf8").trim();
    return SHA.test(sha) ? sha : gitHead(cwd);
  } catch {
    // No `.git`, no commits yet, or a packed ref: let git answer.
    return gitHead(cwd);
  }
}

/** Tracked and untracked-but-not-ignored files, NUL-split, repo-relative. */
export async function gitListFiles(cwd: string): Promise<string[]> {
  const out = await gitOk(cwd, ["ls-files", "-co", "--exclude-standard", "-z"]);
  return out.split("\0").filter(Boolean);
}

/**
 * Contents of many `<rev>:<path>` objects in one `git cat-file --batch` process (no spawn per file).
 * A missing object (new file, no HEAD) maps to null.
 */
export async function gitShowMany(cwd: string, specs: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (specs.length === 0) return out;
  const proc = Bun.spawn(["git", "cat-file", "--batch"], {
    cwd,
    env: process.env,
    stdin: new Blob([`${specs.join("\n")}\n`]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [bytes] = await Promise.all([new Response(proc.stdout).bytes(), new Response(proc.stderr).text(), proc.exited]);
  const dec = new TextDecoder();
  let pos = 0;
  for (const spec of specs) {
    let nl = bytes.indexOf(10, pos);
    if (nl < 0) {
      out.set(spec, null);
      continue;
    }
    const header = dec.decode(bytes.subarray(pos, nl));
    pos = nl + 1;
    const m = /^\S+ (\w+) (\d+)$/.exec(header);
    if (!m || m[1] !== "blob") {
      out.set(spec, null);
      continue;
    }
    const size = Number(m[2]);
    out.set(spec, dec.decode(bytes.subarray(pos, pos + size)));
    pos += size + 1;
  }
  return out;
}
