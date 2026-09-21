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
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Database } from "bun:sqlite";
import type { Command } from "../cli.ts";
import { DB_FILE, SGX_DIR } from "../db/graph.ts";
import { agentCommand } from "./init.ts";
import { openRegistryIfExists, type Registry } from "../workspace/registry.ts";
import { siblingOf } from "../workspace/sibling.ts";

/** A tool call, whatever agent made it. */
export interface GuardCall {
  /** `shell` runs a command line; `search` is a content grep; `glob` lists by pattern; `read` reads a file. */
  kind: "shell" | "search" | "glob" | "read" | "other";
  command?: string;
  pattern?: string;
  path?: string;
  /** For `read`: whether a range was asked for. A ranged read is already targeted. */
  ranged?: boolean;
  /** For `read`: how many lines the range asks for (`Infinity` when it has no end). A range that
   * covers most of a long file is a whole-file read with extra steps. */
  span?: number;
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
  /** Like `file`, but JSON, YAML and TOML count too: sgx outlines them, so a search or listing has an answer. */
  indexed?(rel: string): boolean;
  /** Like `dir`, counting indexed config files. */
  indexedDir?(rel: string): boolean;
  /** Lines of an indexed Markdown document, or null when it is not one. */
  doc?(rel: string): number | null;
  /** An indexed file's outline, one `@handle kind name  L<a>-<b>` line per symbol or section. */
  outline?(rel: string): string[];
  /** The indexed files under a directory (`""` for the root): a listing has an sgx answer. */
  list?(rel: string, opts: { depth?: number; include?: string[] }): { path: string; loc: number }[];
}

/** Languages sgx outlines into symbols. Everything else — docs, JSON, config — stays the shell's. */
const NOT_CODE = ["", "markdown", "json", "yaml", "toml", "html", "css"];
/** Directories the graph never covers, so a search there is never redirected. */
const UNINDEXED = /(^|\/)(node_modules|\.git|\.sgx|dist|build|coverage|vendor|target)(\/|$)/;
/** A whole-file read (or a shell read of a Markdown document) below this is cheap enough to leave alone. */
export const READ_LINES = 200;

/**
 * The most lines one ranged `Read` of a long file may ask for. Past it the range is a whole-file
 * read in two arguments: measured 2026-09-20, the eight biggest ranged reads in a day cost ~30k tok.
 */
export const RANGE_LINES = 250;

/**
 * The most lines of one long file a session may read in ranges. Past it the reads are a whole-file
 * read in chunks: each chunk passes `RANGE_LINES`, and together they cost what the whole file does.
 */
export const SESSION_READ_LINES = 400;

/** Lines of each file this session has already read in ranges; `add` records an allowed read. */
export interface ReadTally {
  seen(file: string): number;
  add(file: string, lines: number): void;
}

/** Lines a Read's `offset`/`limit`/`view_range` ask for; `Infinity` when nothing bounds the end. */
export function spanOf(input: Record<string, unknown>): number {
  const range = input.view_range;
  if (Array.isArray(range) && typeof range[0] === "number") {
    const end = typeof range[1] === "number" && range[1] >= 0 ? range[1] : Infinity;
    return end - range[0] + 1;
  }
  return typeof input.limit === "number" && input.limit > 0 ? input.limit : Infinity;
}
/** Lines of outline a denied `Read` carries: enough to pick a range, not a second copy of the file. */
const OUTLINE_LINES = 60;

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
  const docStmt = db.query<{ loc: number }, [string]>("SELECT loc FROM files WHERE path = ? AND lang = 'markdown'");
  const configStmt = db.query<{ n: number }, [string]>("SELECT 1 AS n FROM files WHERE path = ? AND lang IN ('json', 'yaml', 'toml') LIMIT 1");
  const configDirStmt = db.query<{ n: number }, [string]>("SELECT 1 AS n FROM files WHERE path LIKE ? AND lang IN ('json', 'yaml', 'toml') LIMIT 1");
  // Two levels under the module: a file's declarations and a class's members, a document's headings
  // and their subsections. Deeper symbols are what `show` is for.
  const outlineStmt = db.query<{ handle: string; kind: string; name: string; start_line: number; end_line: number }, [string, number]>(
    `WITH RECURSIVE tree(id, depth) AS (
       SELECT s.id, 0 FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.parent_id IS NULL
       UNION ALL SELECT s.id, tree.depth + 1 FROM symbols s JOIN tree ON s.parent_id = tree.id WHERE tree.depth < 2
     )
      SELECT s.handle, s.kind, s.name, s.start_line, s.end_line FROM symbols s JOIN tree ON tree.id = s.id
      WHERE s.kind != 'module' ORDER BY s.start_line LIMIT ?`,
  );
  const listStmt = db.query<{ path: string; loc: number }, [string, number]>("SELECT path, loc FROM files WHERE substr(path, 1, ?2) = ?1 ORDER BY path");
  return {
    file: (rel) => fileStmt.get(rel, ...NOT_CODE)?.loc ?? null,
    dir: (rel) => !!dirStmt.get(rel === "" ? "%" : `${rel.replace(/[%_]/g, "")}/%`, ...NOT_CODE),
    doc: (rel) => docStmt.get(rel)?.loc ?? null,
    indexed: (rel) => !!configStmt.get(rel),
    indexedDir: (rel) => !!configDirStmt.get(rel === "" ? "%" : `${rel.replace(/[%_]/g, "")}/%`),
    outline: (rel) => outlineStmt.all(rel, OUTLINE_LINES).map((r) => `${r.handle} ${r.kind} ${r.name}  L${r.start_line}-${r.end_line}`),
    list: (rel, opts = {}) => {
      const prefix = rel === "" ? "" : `${rel}/`;
      const globs = (opts.include ?? []).map((g) => new Bun.Glob(g));
      const out: { path: string; loc: number }[] = [];
      for (const r of listStmt.all(prefix, prefix.length)) {
        if (globs.length && !globs.some((g) => g.match(r.path.slice(prefix.length)))) continue;
        if (opts.depth !== undefined && r.path.slice(prefix.length).split("/").length > opts.depth) continue;
        out.push(r);
      }
      return out;
    },
    close: () => db.close(),
  };
}

/**
 * A command line with every heredoc body taken out. `python3 - <<'EOF'` and `cat > f <<EOF` carry
 * data, not commands: a line of it that reads `grep x src` is not a search of anything.
 */
export function stripHeredocs(command: string): string {
  const lines = command.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    out.push(line);
    const tags = [...line.matchAll(/<<(-?)\s*(['"]?)([A-Za-z_][\w-]*)\2/g)];
    for (const [, dash, , tag] of tags) {
      // The body runs to the first line that is the tag alone (`<<-` allows leading tabs).
      while (++i < lines.length && (dash ? lines[i]!.replace(/^\t+/, "") : lines[i]) !== tag);
    }
  }
  return out.join("\n");
}

/**
 * Split a command line into segments on `&&`, `||`, `;` and `|`, and each segment into words. A
 * segment that follows a single `|` is marked `piped`: its input is the previous command's output.
 * Heredoc bodies are dropped first.
 */
export function segments(line: string): (string[] & { piped?: boolean })[] {
  const command = stripHeredocs(line);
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
      // In double quotes bash drops a backslash only before $ ` " \ and a newline: `"a\|b"` keeps it.
      else if (c === "\\" && quote === '"' && i + 1 < command.length) word += '$`"\\\n'.includes(command[i + 1]!) ? command[++i] : c;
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

type What = "search" | "list" | "read";

/** What a verb does to the files it names, or null when it is not a read or a search. */
export function whatOf(verb: string): What | null {
  return SEARCH_VERBS.has(verb) ? "search" : LIST_VERBS.has(verb) ? "list" : READ_VERBS.has(verb) || verb === "sed" ? "read" : null;
}

/**
 * The words after the verb that are paths, by what each verb takes. `null` means "this writes".
 * `what` overrides the verb's own kind: `find … -exec grep` is a search, whatever `find` is.
 */
export function pathsOf(verb: string, args: string[]): { paths: string[]; pattern: string | null; what?: What } | null {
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
    if (args.includes("-delete")) return null;
    // `-exec <cmd> {} ;` is judged by its own verb: grep, cat or `sed -n` read the files find
    // found; rm, `sed -i` or anything else is work on them.
    const exec = args.findIndex((a) => a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir");
    if (exec >= 0) {
      const end = args.findIndex((a, i) => i > exec && (a === ";" || a === "+"));
      const [inner = "", ...innerArgs] = args.slice(exec + 1, end < 0 ? undefined : end).filter((a) => a !== "{}");
      const innerVerb = inner.split("/").pop()!;
      const what = whatOf(innerVerb);
      const parsed = what && what !== "list" ? pathsOf(innerVerb, innerArgs) : null;
      return parsed && what ? { paths, pattern: parsed.pattern, what } : null;
    }
    return { paths, pattern: null };
  }
  return { paths: plain, pattern: null };
}

/** A path, relative to the repository and cut at its first glob; null when it leaves the repository. */
export function repoRelative(root: string, base: string, path: string): string | null {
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

/** An indexed Markdown document too long to read whole, or null. */
function longDoc(index: CodeIndex, rel: string, shown = rel): { path: string; lines: number } | null {
  if (UNINDEXED.test(rel)) return null;
  const lines = index.doc?.(rel) ?? null;
  return lines !== null && lines > READ_LINES ? { path: shown, lines } : null;
}

/**
 * Whether a repository-relative path is indexed code, or a directory holding some. `wide` also
 * counts config (JSON, YAML, TOML): a search or a listing of it has an sgx answer, whereas a
 * plain read of a short config file is left to the shell.
 */
export function touchesCode(index: CodeIndex, rel: string, wide = false): boolean {
  if (UNINDEXED.test(rel)) return false;
  if (index.file(rel) !== null || index.dir(rel)) return true;
  return wide && (index.indexed?.(rel) === true || index.indexedDir?.(rel) === true);
}

/** What a denied shell segment was after, and what to name in the redirect. */
interface Hit {
  what: What;
  target: string;
  /** A Markdown document rather than code: the redirect is by section, not by symbol. */
  doc?: { path: string; lines: number };
  /** For a search in a sibling repository: the path that points `search` there. */
  scope?: string;
}

/** The most files a denied listing carries; past it the redirect names a narrower path. */
const LIST_FILES = 200;

/**
 * The indexed files under a directory, rendered as the answer to an `ls` or a Glob: the call is
 * denied, and the listing arrives in the same turn instead (docs/guard.md). `pattern` is the
 * glob the call asked for, if it named one; without it the answer is one level deep, like `ls`.
 */
export function listing(index: CodeIndex, rel: string, shown: string, pattern: string | null, deep = false): string | null {
  if (!index.list) return null;
  const prefix = rel === "" ? "" : `${rel}/`;
  // A leading `!` excludes what follows, as it does in the clients' own glob inputs.
  const negate = pattern?.startsWith("!") ?? false;
  const glob = pattern ? new Bun.Glob(negate ? pattern.slice(1) : pattern) : null;
  // A pattern carries its own depth (`**/*.ts` walks, `*.ts` reads one level); a bare listing is
  // one level for `ls` and the whole tree for `find`, whose `-name` filters but does not shallow.
  const depth = deep || pattern?.includes("**") ? Infinity : 1;
  const files = index.list(rel, glob ? { include: [negate ? "**/*" : pattern!] } : {}).filter((f) => (glob ? (negate ? !glob.match(f.path.slice(prefix.length)) : true) : true));
  if (files.length === 0) return null;
  // A sibling's answer names absolute paths, as the call did; this repository's stay relative.
  // `f.path` carries the prefix either way, so the absolute form re-roots what follows it.
  const abs = shown !== rel;
  const row = (p: string) => (abs ? `${shown}/${p.slice(prefix.length)}` : p);
  const rows: string[] = [];
  const dirs = new Set<string>();
  for (const f of files) {
    const segs = f.path.slice(prefix.length).split("/");
    if (segs.length > depth) {
      // Deeper than the listing reads: its first level still shows, as a directory.
      dirs.add(segs.slice(0, depth).join("/"));
      continue;
    }
    rows.push(`${row(f.path)} · ${f.loc} lines`);
  }
  rows.push(...[...dirs].map((d) => row(`${prefix}${d}/`)));
  rows.sort();
  const head = `sgx answered this listing from the graph · ${rows.length} entr${rows.length === 1 ? "y" : "ies"}${pattern ? ` matching ${quoteArg(pattern)}` : ""} under ${shown || "."}:`;
  const shownRows = rows.slice(0, LIST_FILES);
  return [head, ...shownRows, ...(rows.length > LIST_FILES ? [`… and ${rows.length - LIST_FILES} more; outline a narrower path`] : [])].join("\n");
}

/** The redirect, named for what the call was doing. `cli` is how to run sgx from a shell. */
function advice(hit: Hit, cli: string): string {
  const { what, target, doc, scope } = hit;
  if (doc) {
    const tool = what === "search" ? `search ${target} ${doc.path}` : `outline ${doc.path}, then show <@handle> (range= or around= for one part)`;
    const shell = what === "search" ? `${cli} search ${target} ${doc.path}` : `${cli} outline ${doc.path}`;
    return [
      `${doc.path} is ${doc.lines} lines and sgx indexes it by section: use its ${tool} instead — the exact text with its line range, for a fraction of the tokens.`,
      `If the sgx MCP tools are not loaded yet, load them first; or run the CLI through the shell: \`${shell}\`.`,
      `Documents under ${READ_LINES} lines, and reads that feed a pipe, are not guarded.`,
    ].join(" ");
  }
  const at = scope ? ` ${scope}` : "";
  const tool = what === "search" ? `search ${target}${at} (any text, code and docs) or find ${target} (a name)` : what === "list" ? `outline ${target || "."}` : `outline ${target}, then show <handle> (range= or around= for one part)`;
  const shell = what === "search" ? `${cli} search ${target}${at}` : what === "list" ? `${cli} outline ${target || "."}` : `${cli} outline ${target}`;
  return [
    `sgx indexes this code: use its ${tool} instead — it answers from the graph, with exact source and stable handles, for a fraction of the tokens.`,
    `If the sgx MCP tools are not loaded yet (some clients defer them), load them first; or run the CLI through the shell: \`${shell}\`.`,
    "Files sgx does not index (dependencies, short docs, anything outside this repository) and plain reads of config are not guarded.",
  ].join(" ");
}

/**
 * Why a whole-file read of a long file is denied, and the way through: its outline, so the next
 * call is a ranged read of the span it needs (enough for an edit) or a `show`.
 */
function readAdvice(rel: string, shown: string, lines: number, index: CodeIndex, cli: string, wide = false): string {
  const outline = index.outline?.(rel) ?? [];
  return [
    `${shown} is ${lines} lines${wide ? ` and that range is over ${RANGE_LINES} of them` : ""}: read the part you need with a ranged Read of at most ${RANGE_LINES} lines (offset/limit — enough before an Edit), or \`show <handle>\` (MCP, or \`${cli} show <handle>\` through the shell).`,
    outline.length ? `Its outline:\n${outline.join("\n")}${outline.length >= OUTLINE_LINES ? `\n… (\`${cli} outline ${shown}\` for the rest)` : ""}` : `Its outline: \`${cli} outline ${shown}\`.`,
  ].join("\n");
}

const quoteArg = (s: string): string => (/^[\w./@:-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** A sibling repository's index, for a path outside this one (docs/token-budget.md P7). */
export type Siblings = (abs: string) => { root: string; index: CodeIndex } | null;

/** Where a path lands: the index that answers for it, the path relative to that index's root, and how to name it. */
export interface Place {
  rel: string;
  index: CodeIndex;
  /** What the redirect names: repository-relative here, absolute in a sibling. */
  shown: string;
  sibling: boolean;
  /** The repository whose graph answers: this one, or the sibling a path landed in. */
  root: string;
}

/**
 * Where a path lands, shared by every decision that names a path: the repository's index when the
 * path is inside it, the sibling's when another registered repository holds it, null when neither
 * indexes it. `siblings` is only asked for a path that leaves the repository.
 */
export function placePath(root: string, index: CodeIndex, base: string, path: string, siblings?: Siblings): Place | null {
  const rel = repoRelative(root, base, path);
  if (rel !== null) return { rel, index, shown: rel, sibling: false, root };
  const sib = siblings?.(resolve(base, path.replace(/[*?[{].*$/, "") || "."));
  const srel = sib ? repoRelative(sib.root, base, path) : null;
  return sib && srel !== null ? { rel: srel, index: sib.index, shown: join(sib.root, srel), sibling: true, root: sib.root } : null;
}

/**
 * The sibling resolver `guard` and the transparent decisions share: registered repositories,
 * looked up lazily and closed by `close`. Any failure — no registry, a locked database — answers
 * null, which leaves the path unguarded, exactly as `guard` already fails open.
 */
export function openSiblings(root: string): { siblings: Siblings; close(): void } {
  let reg: Registry | null | undefined;
  const opened = new Map<string, ReturnType<typeof openIndex>>();
  return {
    siblings: (abs) => {
      reg ??= openRegistryIfExists();
      const sib = reg ? siblingOf(root, abs, reg) : null;
      if (!sib) return null;
      if (!opened.has(sib.root)) opened.set(sib.root, openIndex(sib.root));
      const index = opened.get(sib.root);
      return index ? { root: sib.root, index } : null;
    },
    close: () => {
      for (const i of opened.values()) i?.close();
      reg?.close();
    },
  };
}

/**
 * Decide one call. Pure: the graph is behind `index`, and `cwd` is where the agent's shell stands.
 * `siblings` answers for paths outside the repository that another registered one indexes.
 *
 * Each segment of a shell line is judged on its own: a search chained beside a test run, a git
 * command or a `python3` script is still a search, and letting the line through for its company was
 * the guard's biggest leak (docs/guard.md). What stays the shell's: segments that write, segments
 * that filter a pipe, and everything that is not a read or a search.
 */
export function decide(call: GuardCall, root: string, index: CodeIndex, cli = "sgx", cwd = root, siblings?: Siblings, reads?: ReadTally): Decision {
  const place = (base: string, path: string): Place | null => placePath(root, index, base, path, siblings);
  // A search in a sibling names its path, so the redirect searches that repository.
  const scopeOf = (at: Place) => (at.sibling ? { scope: quoteArg(at.shown) } : {});
  if (call.kind === "search") {
    const at = place(cwd, call.path ?? ".");
    if (at === null) return { action: "allow" };
    const pattern = quoteArg(call.pattern ?? "<name>");
    if (touchesCode(at.index, at.rel, true)) return { action: "deny", reason: advice({ what: "search", target: pattern, ...scopeOf(at) }, cli) };
    const doc = longDoc(at.index, at.rel, at.shown);
    return doc ? { action: "deny", reason: advice({ what: "search", target: pattern, doc }, cli) } : { action: "allow" };
  }
  if (call.kind === "glob") {
    const at = place(cwd, join(call.path ?? ".", call.pattern ?? ""));
    if (at === null || !touchesCode(at.index, at.rel, true)) return { action: "allow" };
    // The answer carries the listing itself, so a client that blocks on a nudge (opencode) or
    // attaches it as context (Claude Code) serves the result in the same turn either way.
    const files = listing(at.index, at.rel, at.shown, typeof call.pattern === "string" && call.pattern ? call.pattern : null);
    const base = advice({ what: "list", target: at.shown }, cli);
    return { action: "nudge", reason: files ? `${base}\n\n${files}` : base };
  }
  if (call.kind === "read") {
    // A ranged read is targeted, and it is all Claude Code needs before an Edit (checked
    // 2026-09-20), so only an unranged read of a long indexed file is denied.
    // A range wider than RANGE_LINES is not targeted: it is a whole-file read in two arguments.
    if (!call.path) return { action: "allow" };
    const targeted = call.ranged && (call.span ?? 0) <= RANGE_LINES;
    if (targeted && !reads) return { action: "allow" };
    const at = place(cwd, call.path);
    if (at === null || UNINDEXED.test(at.rel)) return { action: "allow" };
    const lines = at.index.file(at.rel) ?? at.index.doc?.(at.rel) ?? null;
    if (lines === null || lines <= READ_LINES) return { action: "allow" };
    if (!targeted) return { action: "deny", reason: readAdvice(at.rel, at.shown, lines, at.index, cli, call.ranged) };
    // Ranges of one file add up across the session: past SESSION_READ_LINES they are the whole file in chunks.
    const seen = reads!.seen(at.shown);
    const span = Math.min(call.span ?? 0, lines);
    if (seen + span > SESSION_READ_LINES) {
      return { action: "deny", reason: `This session has read ${seen} lines of ${at.shown} in ranges already; the rest in chunks costs what the whole file does. ${readAdvice(at.rel, at.shown, lines, at.index, cli)}` };
    }
    reads!.add(at.shown, span);
    return { action: "allow" };
  }
  if (call.kind !== "shell" || !call.command) return { action: "allow" };

  let base = cwd;
  let hit: Hit | null = null;
  let work = false;
  // Every path a denied listing named, so a multi-path `ls src docs` answers for both.
  const lists: { at: Place; deep: boolean }[] = [];
  const segs = segments(call.command);
  for (const [n, all] of segs.entries()) {
    // `VAR=value cmd`: the assignment is not the verb.
    const start = all.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w));
    if (start < 0) continue;
    const words = Object.assign(all.slice(start), { piped: all.piped });
    const [first = "", ...rest] = words;
    let verb = first.split("/").pop()!;
    let args = rest;
    if (verb === "git" && rest[0] === "grep") [verb, args] = ["git-grep", rest.slice(1)];
    if (verb === "cd") {
      base = resolve(base, rest[0] ?? root);
      continue;
    }
    if (NEUTRAL.has(verb)) continue;
    // Anything else — an edit, a test run, git, a build, sgx itself — is work, and left alone.
    const parsed = whatOf(verb) ? pathsOf(verb, args) : null;
    const what = parsed?.what ?? whatOf(verb);
    if (!what || !parsed) {
      work = true;
      continue;
    }
    // No path means where the shell stands — `rg foo` and `ls` search the repository — unless the
    // command reads a pipe: `… | grep foo` filters the output before it, not the repository.
    // `grep x` with no path and no `-r` reads stdin (`< file`, a heredoc), not the repository.
    const stdin = verb !== "rg" && verb !== "git-grep" && what === "search" && !args.some((a) => /^-[A-Za-z]*[rR]/.test(a) || a === "--recursive");
    const paths = parsed.paths.length ? parsed.paths : what === "read" || words.piped || stdin ? [] : ["."];
    // A document is guarded more loosely than code: a read that feeds a pipe or filters one is
    // left alone, since what reaches the agent is whatever the pipe keeps.
    const pipes = !!words.piped || !!segs[n + 1]?.piped;
    const target = what === "search" ? quoteArg(parsed.pattern ?? "<name>") : null;
    for (const p of paths) {
      const at = place(base, p);
      if (at === null) continue;
      if (touchesCode(at.index, at.rel, what !== "read")) {
        hit ??= { what, target: target ?? at.shown, ...(target ? scopeOf(at) : {}) };
        if (what === "list") lists.push({ at, deep: verb === "find" || verb === "tree" });
      }
      const doc = what !== "list" && !pipes ? longDoc(at.index, at.rel, at.shown) : null;
      if (doc) hit ??= { what, target: target ?? at.shown, doc };
    }
  }
  if (!hit) return { action: "allow" };
  let reason = advice(hit, cli);
  if (hit.what === "list") {
    // A denied `ls`/`find` answers in place: the files come back in the denial, like the Grep
    // content mode, so the agent's listing arrives without a second call.
    const files = lists.map((l) => listing(l.at.index, l.at.rel, l.at.shown, null, l.deep)).filter((x): x is string => x !== null);
    if (files.length) reason = `${reason}\n\n${files.join("\n\n")}`;
  }
  return { action: "deny", reason: work ? `${reason} Run the rest of the line without it.` : reason };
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
  if (["bash", "shell", "exec_command", "local_shell", "container.exec", "run_shell_command", "run_command"].includes(t)) return { kind: "shell", ...(cmd() ? { command: cmd()! } : {}) };
  if (t === "grep" || t === "search" || t === "search_file_content" || t === "grep_files") {
    const path = str("path", "include", "dir_path");
    const pattern = str("pattern", "query");
    return { kind: "search", ...(path ? { path } : {}), ...(pattern ? { pattern } : {}) };
  }
  if (t === "glob" || t === "glob_files" || t === "list" || t === "ls" || t === "list_directory") {
    const path = str("path", "dir_path");
    const pattern = str("pattern");
    return { kind: "glob", ...(path ? { path } : {}), ...(pattern ? { pattern } : {}) };
  }
  if (t === "read" || t === "read_file" || t === "view") {
    const path = str("file_path", "filePath", "path", "absolute_path");
    const ranged = input.offset !== undefined || input.limit !== undefined || input.view_range !== undefined;
    return { kind: "read", ...(path ? { path } : {}), ranged, ...(ranged ? { span: spanOf(input) } : {}) };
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

/**
 * The root of the linked git worktree of `root`'s repository that holds `cwd`, or null. A worktree's
 * `.git` is a file naming `<root>/.git/worktrees/<name>`; reading it costs no git process.
 */
export function worktreeRoot(cwd: string, root: string): string | null {
  const common = join(real(root), ".git", "worktrees");
  for (let dir = real(cwd); ; dir = dirname(dir)) {
    const dotgit = join(dir, ".git");
    if (existsSync(dotgit)) {
      try {
        const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, "utf8"));
        return m && real(resolve(dir, m[1]!.trim())).startsWith(`${common}/`) ? dir : null;
      } catch {
        return null; // a directory: an ordinary repository, not a worktree
      }
    }
    if (dirname(dir) === dir) return null;
  }
}

/** Decide for a repository on disk. Any failure — no graph, a locked database — is an allow. */
export function guard(root: string, call: GuardCall, opts: { mode?: GuardMode; cli?: string; cwd?: string; reads?: ReadTally } = {}): Decision {
  const mode = opts.mode ?? guardMode();
  if (mode === "off" || call.kind === "other") return { action: "allow" };
  let index: ReturnType<typeof openIndex> = null;
  // Opened only when a path leaves the repository: most calls never touch the registry.
  const sibs = openSiblings(root);
  try {
    index = openIndex(root);
    if (!index) return { action: "allow" };
    const cwd = opts.cwd ?? root;
    // A harness worker's worktree has no graph of its own; its paths are the main repository's.
    const top = worktreeRoot(cwd, root) ?? root;
    const decision = decide(call, top, index, opts.cli, cwd, sibs.siblings, opts.reads);
    return mode === "nudge" && decision.action === "deny" ? { ...decision, action: "nudge" } : decision;
  } catch {
    return { action: "allow" };
  } finally {
    index?.close();
    sibs.close();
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
    const self = agentCommand();
    const call = normalise(payload.tool ?? "", payload.input ?? {});
    // `--transparent` (docs/transparent.md): a rewrite comes back as `{action: "rewrite", command}`
    // for the caller to run instead; a search tool that returns lines is answered in the reason.
    if (ctx.args.includes("--transparent")) {
      const { decideTransparent } = await import("./transparent.ts");
      const mode = at("--mode");
      ctx.out(JSON.stringify(decideTransparent(payload.tool ?? "", payload.input ?? {}, call, ctx.root, { cli: [self.command, ...self.args], ...(payload.cwd ? { cwd: payload.cwd } : {}), ...(mode ? { mode } : {}), grepContent: true })));
      return 0;
    }
    const decision = guard(ctx.root, call, {
      mode: guardMode(at("--mode")),
      cli: [self.command, ...self.args].join(" "),
      ...(payload.cwd ? { cwd: payload.cwd } : {}),
    });
    ctx.out(JSON.stringify(decision));
    return 0;
  },
};
