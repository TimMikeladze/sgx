/**
 * The guard: sgx's routing rule, enforced rather than suggested (docs/guard.md).
 *
 * `ROUTING_LINE` reaches an agent as an instruction, and instructions lose — to a system prompt that
 * says "work through Bash", or to a client that has not loaded sgx's tools yet when the first search
 * happens. A pre-tool hook is not advice: a denied call does not run, and the agent reads why.
 *
 * One decision, many agents. Every client's tool call is first normalised to a {@link GuardCall}:
 * Claude Code and Codex through `sgx hook pre-tool` (they share the hook JSON), opencode through a
 * plugin that calls `sgx guard`, anything else through `sgx guard` directly. Nothing here knows
 * which agent asked.
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Database } from "bun:sqlite";
import type { Command } from "../cli.ts";
import { DB_FILE, SGX_DIR } from "../db/graph.ts";
import { selfCommand } from "./init.ts";

/** A tool call, whatever agent made it. */
export interface GuardCall {
  /** `shell` runs a command line; `search` is a content grep; `glob` lists by pattern; `read` reads a file. */
  kind: "shell" | "search" | "glob" | "read" | "other";
  command?: string;
  pattern?: string;
  path?: string;
  /** For `read`: whether a range was asked for. A ranged read is already targeted. */
  ranged?: boolean;
}

export interface Decision {
  action: "allow" | "deny" | "nudge";
  /** For `deny` and `nudge`: what the agent is told. */
  reason?: string;
}

/** How the guard sees the graph: is this indexed code, and how long is it. */
export interface CodeIndex {
  /** Lines of an indexed code file, or null when it is not one. */
  file(rel: string): number | null;
  /** Whether a directory (`""` for the root) holds indexed code. */
  dir(rel: string): boolean;
}

/** Languages sgx outlines into symbols. Everything else — docs, JSON, config — stays the shell's. */
const NOT_CODE = ["", "markdown", "json", "yaml", "toml", "html", "css"];
/** Directories the graph never covers, so a search there is never redirected. */
const UNINDEXED = /(^|\/)(node_modules|\.git|\.sgx|dist|build|coverage|vendor|target)(\/|$)/;
/** A whole-file read below this is cheap enough not to comment on. */
export const READ_LINES = 200;

const SEARCH_VERBS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "git-grep"]);
const LIST_VERBS = new Set(["find", "fd", "ls", "tree"]);
const READ_VERBS = new Set(["cat", "head", "tail", "less", "more", "bat", "nl"]);
/** Commands that change nothing and read nothing worth redirecting; they do not make a line "work". */
const NEUTRAL = new Set(["cd", "echo", "printf", "wc", "sort", "uniq", "cut", "true", "pwd", "xargs", "tr", "column"]);

/** The graph for `root`, read-only; null when there is none yet (then nothing is guarded). */
export function openIndex(root: string): (CodeIndex & { close(): void }) | null {
  const path = join(root, SGX_DIR, DB_FILE);
  if (!existsSync(path)) return null;
  const db = new Database(path, { readonly: true });
  const placeholders = NOT_CODE.map(() => "?").join(", ");
  const fileStmt = db.query<{ loc: number }, string[]>(`SELECT loc FROM files WHERE path = ? AND lang NOT IN (${placeholders})`);
  const dirStmt = db.query<{ n: number }, string[]>(`SELECT 1 AS n FROM files WHERE path LIKE ? AND lang NOT IN (${placeholders}) LIMIT 1`);
  return {
    file: (rel) => fileStmt.get(rel, ...NOT_CODE)?.loc ?? null,
    dir: (rel) => !!dirStmt.get(rel === "" ? "%" : `${rel.replace(/[%_]/g, "")}/%`, ...NOT_CODE),
    close: () => db.close(),
  };
}

/**
 * Split a command line into segments on `&&`, `||`, `;` and `|`, and each segment into words. A
 * segment that follows a single `|` is marked `piped`: its input is the previous command's output.
 */
export function segments(command: string): (string[] & { piped?: boolean })[] {
  const out: (string[] & { piped?: boolean })[] = [];
  let words: string[] & { piped?: boolean } = [];
  let piped = false;
  let word = "";
  let quote: string | null = null;
  let quoted = false;
  const endWord = () => {
    if (word || quoted) words.push(word);
    word = "";
    quoted = false;
  };
  const endSegment = (nextPiped = false) => {
    endWord();
    if (words.length) {
      if (piped) words.piped = true;
      out.push(words);
    }
    words = [];
    piped = nextPiped;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      quoted = true;
    } else if (c === "\\" && i + 1 < command.length) word += command[++i];
    else if (c === " " || c === "\t") endWord();
    else if (c === "\n" || c === ";") endSegment();
    else if (c === "&" || c === "|") {
      const doubled = command[i + 1] === c;
      if (doubled) i++;
      endSegment(c === "|" && !doubled);
    } else word += c;
  }
  endSegment();
  return out;
}

/** The words after the verb that are paths, by what each verb takes. `null` means "this writes". */
function pathsOf(verb: string, args: string[]): { paths: string[]; pattern: string | null } | null {
  if (args.some((a) => a === ">" || a === ">>" || a.startsWith(">") || a === "tee")) return null;
  const plain: string[] = [];
  let patternGiven = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-e" || a === "--regexp" || a === "-f") {
      patternGiven = true;
      plain.unshift(args[++i] ?? "");
      continue;
    }
    // A flag's value (`-n 20`, `-A 3`, `--type ts`) is not a path; a bare number never is one.
    if (a.startsWith("-")) continue;
    if (/^\d+$/.test(a)) continue;
    plain.push(a);
  }
  if (SEARCH_VERBS.has(verb)) {
    const [pattern = "", ...paths] = plain;
    return { paths, pattern: patternGiven ? plain[0] ?? pattern : pattern };
  }
  if (verb === "sed") {
    if (!args.includes("-n") || args.some((a) => a.startsWith("-i"))) return null;
    const [, ...paths] = plain;
    return { paths, pattern: null };
  }
  if (verb === "find") {
    // `find src -name '*.ts'`: the paths come before the first expression.
    const paths: string[] = [];
    for (const a of args) {
      if (a.startsWith("-") || a === "(" || a === "!") break;
      paths.push(a);
    }
    if (args.some((a) => a === "-delete" || a === "-exec" || a === "-execdir")) return null;
    return { paths, pattern: null };
  }
  return { paths: plain, pattern: null };
}

/** A path, relative to the repository and cut at its first glob; null when it leaves the repository. */
function repoRelative(root: string, base: string, path: string): string | null {
  // `src/**/*.ts` searches `src`: keep what precedes the first glob, minus its partial segment.
  const glob = path.search(/[*?[{]/);
  const cut = glob < 0 ? path : path.slice(0, glob).replace(/[^/]*$/, "");
  const abs = resolve(base, cut || ".");
  const rel = relative(real(root), real(abs)).replaceAll("\\", "/");
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
}

/** Symlinks resolved (macOS temp dirs live behind one), tolerating a path that does not exist yet. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
}

/** Whether a repository-relative path is indexed code, or a directory holding some. */
function touchesCode(index: CodeIndex, rel: string): boolean {
  if (UNINDEXED.test(rel)) return false;
  return index.file(rel) !== null || index.dir(rel);
}

/** The redirect, named for what the call was doing. `cli` is how to run sgx from a shell. */
function advice(what: "search" | "list" | "read", target: string, cli: string): string {
  const tool = what === "search" ? `find ${target} (a name) or where "<question>"` : what === "list" ? `outline ${target || "."}` : `outline ${target}, then show <handle>`;
  const shell = what === "search" ? `${cli} find ${target}` : what === "list" ? `${cli} outline ${target || "."}` : `${cli} outline ${target}`;
  return [
    `sgx indexes this code: use its ${tool} instead — it answers from the graph, with exact source and stable handles, for a fraction of the tokens.`,
    `If the sgx MCP tools are not loaded yet (some clients defer them), load them first; or run the CLI through the shell: \`${shell}\`.`,
    "Files sgx does not index (dependencies, docs, config, anything outside this repository) are not guarded.",
  ].join(" ");
}

const quoteArg = (s: string): string => (/^[\w./@:-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/**
 * Decide one call. Pure: the graph is behind `index`, and `cwd` is where the agent's shell stands.
 *
 * A shell line is redirected only when *every* segment is a read or a search: the moment anything
 * in it writes, tests, builds or talks to git, it is work, and the guard stays out of work.
 */
export function decide(call: GuardCall, root: string, index: CodeIndex, cli = "sgx", cwd = root): Decision {
  if (call.kind === "search") {
    const rel = repoRelative(root, cwd, call.path ?? ".");
    if (rel === null || !touchesCode(index, rel)) return { action: "allow" };
    return { action: "deny", reason: advice("search", quoteArg(call.pattern ?? "<name>"), cli) };
  }
  if (call.kind === "glob") {
    const rel = repoRelative(root, cwd, join(call.path ?? ".", call.pattern ?? ""));
    if (rel === null || !touchesCode(index, rel)) return { action: "allow" };
    return { action: "nudge", reason: advice("list", rel, cli) };
  }
  if (call.kind === "read") {
    // Never denied: an agent must read a file before it may edit it, and a ranged read is targeted.
    if (!call.path || call.ranged) return { action: "allow" };
    const rel = repoRelative(root, cwd, call.path);
    if (rel === null || UNINDEXED.test(rel)) return { action: "allow" };
    const lines = index.file(rel);
    if (lines === null || lines <= READ_LINES) return { action: "allow" };
    return { action: "nudge", reason: `${rel} is ${lines} lines. ${advice("read", rel, cli)}` };
  }
  if (call.kind !== "shell" || !call.command) return { action: "allow" };

  let base = cwd;
  let hit: { what: "search" | "list" | "read"; target: string } | null = null;
  for (const words of segments(call.command)) {
    const [first = "", ...rest] = words;
    let verb = first.split("/").pop()!;
    let args = rest;
    if (verb === "git" && rest[0] === "grep") [verb, args] = ["git-grep", rest.slice(1)];
    if (verb === "cd") {
      base = resolve(base, rest[0] ?? root);
      continue;
    }
    if (NEUTRAL.has(verb)) continue;
    const what = SEARCH_VERBS.has(verb) ? "search" : LIST_VERBS.has(verb) ? "list" : READ_VERBS.has(verb) || verb === "sed" ? "read" : null;
    // Anything else — an edit, a test run, git, a build, sgx itself — makes the line work.
    if (!what) return { action: "allow" };
    const parsed = pathsOf(verb, args);
    if (!parsed) return { action: "allow" };
    // No path means where the shell stands — `rg foo` and `ls` search the repository — unless the
    // command reads a pipe: `… | grep foo` filters the output before it, not the repository.
    const paths = parsed.paths.length ? parsed.paths : what === "read" || words.piped ? [] : ["."];
    for (const p of paths) {
      const rel = repoRelative(root, base, p);
      if (rel !== null && touchesCode(index, rel)) {
        hit ??= { what, target: what === "search" ? quoteArg(parsed.pattern ?? "<name>") : rel };
      }
    }
  }
  if (!hit) return { action: "allow" };
  return { action: "deny", reason: advice(hit.what, hit.target, cli) };
}

/**
 * A client's tool call, normalised. Claude Code, Codex and opencode name the same tools differently
 * (`Bash`/`shell`/`bash`, `Grep`/`grep`, `file_path`/`filePath`); this is the one place that knows.
 */
export function normalise(tool: string, input: Record<string, unknown>): GuardCall {
  const str = (...keys: string[]): string | undefined => {
    for (const k of keys) if (typeof input[k] === "string" && input[k]) return input[k] as string;
    return undefined;
  };
  const cmd = (): string | undefined => {
    const c = input.command ?? input.cmd;
    if (Array.isArray(c)) {
      // Codex passes `["bash", "-lc", "<line>"]`; the line is what runs.
      const i = c.findIndex((x) => x === "-c" || x === "-lc");
      return i >= 0 ? String(c[i + 1] ?? "") : c.map(String).join(" ");
    }
    return typeof c === "string" ? c : undefined;
  };
  const t = tool.toLowerCase();
  if (["bash", "shell", "exec_command", "local_shell", "container.exec", "run_shell_command"].includes(t)) return { kind: "shell", ...(cmd() ? { command: cmd()! } : {}) };
  if (t === "grep" || t === "search" || t === "search_file_content") {
    const path = str("path", "include", "dir_path");
    const pattern = str("pattern", "query");
    return { kind: "search", ...(path ? { path } : {}), ...(pattern ? { pattern } : {}) };
  }
  if (t === "glob" || t === "list" || t === "ls" || t === "list_directory") {
    const path = str("path", "dir_path");
    const pattern = str("pattern");
    return { kind: "glob", ...(path ? { path } : {}), ...(pattern ? { pattern } : {}) };
  }
  if (t === "read" || t === "read_file" || t === "view") {
    const path = str("file_path", "filePath", "path", "absolute_path");
    const ranged = input.offset !== undefined || input.limit !== undefined || input.view_range !== undefined;
    return { kind: "read", ...(path ? { path } : {}), ranged };
  }
  return { kind: "other" };
}

/** The mode a guard runs in: `deny` blocks, `nudge` only comments, `off` says nothing. */
export type GuardMode = "deny" | "nudge" | "off";

export function guardMode(flag?: string, env: Record<string, string | undefined> = process.env): GuardMode {
  if (env.SGX_DISABLE) return "off";
  const value = (flag ?? env.SGX_GUARD ?? "deny").toLowerCase();
  return value === "off" || value === "0" || value === "false" ? "off" : value === "nudge" ? "nudge" : "deny";
}

/** Decide for a repository on disk. Any failure — no graph, a locked database — is an allow. */
export function guard(root: string, call: GuardCall, opts: { mode?: GuardMode; cli?: string; cwd?: string } = {}): Decision {
  const mode = opts.mode ?? guardMode();
  if (mode === "off" || call.kind === "other") return { action: "allow" };
  let index: ReturnType<typeof openIndex> = null;
  try {
    index = openIndex(root);
    if (!index) return { action: "allow" };
    const decision = decide(call, root, index, opts.cli, opts.cwd ?? root);
    return mode === "nudge" && decision.action === "deny" ? { ...decision, action: "nudge" } : decision;
  } catch {
    return { action: "allow" };
  } finally {
    index?.close();
  }
}

/**
 * `sgx guard`: the same decision for any client without a hook contract of its own — the opencode
 * plugin calls it, and so can a wrapper around any other agent. Reads `{ "tool", "input", "cwd" }`
 * on stdin (or `--tool` and `--input`), prints the decision as JSON, and always exits 0.
 */
export const guardCommand: Command = {
  summary: "decide a tool call against sgx's routing rule: allow, deny or nudge (JSON in, JSON out)",
  owner: "T7",
  async run(ctx) {
    const at = (flag: string) => {
      const i = ctx.args.indexOf(flag);
      return i >= 0 ? ctx.args[i + 1] : undefined;
    };
    let payload: { tool?: string; input?: Record<string, unknown>; cwd?: string } = {};
    try {
      payload = at("--tool")
        ? { tool: at("--tool"), input: JSON.parse(at("--input") ?? "{}") as Record<string, unknown> }
        : (JSON.parse((await Bun.stdin.text()).trim() || "{}") as typeof payload);
    } catch {
      payload = {};
    }
    const self = selfCommand();
    const decision = guard(ctx.root, normalise(payload.tool ?? "", payload.input ?? {}), {
      mode: guardMode(at("--mode")),
      cli: [self.command, ...self.args].join(" "),
      ...(payload.cwd ? { cwd: payload.cwd } : {}),
    });
    ctx.out(JSON.stringify(decision));
    return 0;
  },
};
