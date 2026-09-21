/**
 * Transparent mode (docs/transparent.md): sgx under the agent's own habits instead of beside them.
 *
 * The classic guard denies a grep and names the sgx tool to use instead, which costs the agent a
 * turn, and asks it to carry sgx's tool schemas, routing text and map in every turn's context.
 * Here nothing is added at session start. A grep sgx can reproduce is rewritten into `sgx search` before
 * it runs (Claude Code's `updatedInput`). The built-in Grep, which cannot be swapped for another
 * tool, is answered inside its denial, so the result arrives in the same turn either way. Whatever
 * sgx cannot reproduce faithfully runs as the agent wrote it.
 */
import { join, resolve } from "node:path";
import { openGraph } from "../db/graph.ts";
import { renderSearch, searchText, type SearchOptions } from "../index/grep.ts";
import { guard, guardMode, listing, openIndex, openSiblings, placePath, pathsOf, touchesCode, whatOf, RANGE_LINES, READ_LINES, repoRelative, segments, type CodeIndex, type Decision, type GuardCall, type Place, type ReadTally, type Siblings } from "./guard.ts";

/** A whole-file read below this is left alone: the refactors in docs/token-budget.md (phase 9) paid more for chunks. */
export const TRANSPARENT_READ_LINES = 400;

/**
 * A search with at most this many hits runs as the agent wrote it. Grep's raw lines are what a narrow
 * task needs: answering a small grep with sgx's grouped, capped output cost turns (docs/token-budget.md,
 * phase 10 — the agent read the files it could no longer see every hit of). sgx steps in when
 * the raw output would be the expensive part.
 */
export const TRANSPARENT_SEARCH_HITS = 40;

/** `SGX_TRANSPARENT_SEARCH_HITS` overrides the threshold (0: every search sgx can reproduce). */
export const searchHitsThreshold = (env: Record<string, string | undefined> = process.env): number => {
  const n = Number(env.SGX_TRANSPARENT_SEARCH_HITS);
  return env.SGX_TRANSPARENT_SEARCH_HITS !== undefined && Number.isFinite(n) && n >= 0 ? n : TRANSPARENT_SEARCH_HITS;
};

/** How many lines a planned search would match; the caller decides whether that is worth replacing. */
export type CountHits = (plan: SearchPlan, rels: string[]) => number;

const searchOptions = (plan: SearchPlan, rels: string[]): SearchOptions => ({
  paths: rels.filter((r) => r !== ""),
  word: plan.word,
  include: plan.include,
  ...(plan.caseSensitive === undefined ? {} : { caseSensitive: plan.caseSensitive }),
});

/** Counting against the graph at `root`, for a hook that has only the read-only index open. */
export function graphCounter(root: string): CountHits & { close(): void } {
  let graph: ReturnType<typeof openGraph> | null = null;
  const count = ((plan: SearchPlan, rels: string[]) => {
    graph ??= openGraph(root);
    return searchText(graph, plan.query, { ...searchOptions(plan, rels), limit: 1 }).total;
  }) as CountHits & { close(): void };
  count.close = () => graph?.close();
  return count;
}

/** What a transparent decision can be: the classic allow/deny, or a rewrite of the command. */
export type TransparentDecision = Decision | { action: "rewrite"; command: string; reason: string };

/** A grep, as `sgx search` arguments; null when its meaning would not survive the move. */
export interface SearchPlan {
  query: string;
  paths: string[];
  caseSensitive: boolean | undefined;
  word: boolean;
  include: string[];
  limit?: number;
}

/** ripgrep's `--type` names, as the basename globs `--include` takes. */
const TYPES: Record<string, string[]> = {
  ts: ["*.ts", "*.tsx", "*.mts", "*.cts"],
  js: ["*.js", "*.jsx", "*.mjs", "*.cjs"],
  py: ["*.py", "*.pyi"],
  go: ["*.go"],
  rust: ["*.rs"],
  java: ["*.java"],
  md: ["*.md", "*.mdx"],
  markdown: ["*.md", "*.mdx"],
  json: ["*.json"],
  yaml: ["*.yaml", "*.yml"],
  css: ["*.css"],
  html: ["*.html", "*.htm"],
  cs: ["*.cs"],
  rb: ["*.rb"],
  ruby: ["*.rb"],
  php: ["*.php"],
  swift: ["*.swift"],
  kotlin: ["*.kt", "*.kts"],
};

const META = /[.*+?^${}()|[\]\\]/;

/** A literal query for sgx: text as is, unless it would read as `/re/`, which then becomes one. */
function literal(text: string): string {
  return /^\/.+\/[a-z]*$/.test(text) ? `/${text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/` : text;
}

/**
 * A basic (POSIX BRE) grep pattern as a JavaScript one: `\|`, `\(`, `\)`, `\{`, `\}`, `\+`, `\?`
 * take their extended meaning, and the bare characters are literal. Null for bracket classes
 * (`[[:space:]]`) JavaScript does not have.
 */
export function breToJs(pattern: string): string | null {
  if (pattern.includes("[[:")) return null;
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\" && i + 1 < pattern.length) {
      const n = pattern[++i]!;
      out += "|(){}+?".includes(n) ? n : `\\${n}`;
    } else out += "|(){}+?".includes(c) ? `\\${c}` : c;
  }
  return out;
}

/** An extended pattern (grep -E, rg) as a JavaScript one; null for syntax JavaScript does not share. */
const ereToJs = (pattern: string): string | null => (pattern.includes("[[:") || /\(\?[a-z]*\)/.test(pattern) ? null : pattern);

/**
 * Parse one search command (`grep`, `egrep`, `fgrep`, `rg`, `git grep`, as words) into what `sgx
 * search` needs. Null for anything whose output sgx does not reproduce: listing files (`-l`),
 * counting (`-c`), only-matching (`-o`), inverting (`-v`), a per-file cap, an unknown flag.
 */
export function planSearch(words: string[]): SearchPlan | null {
  let [verb = "", ...args] = words;
  verb = verb.split("/").pop()!;
  if (verb === "git") {
    if (args[0] !== "grep") return null;
    verb = "git-grep";
    args = args.slice(1);
  }
  const rg = verb === "rg";
  if (!["grep", "egrep", "fgrep", "rg", "git-grep"].includes(verb)) return null;
  let syntax: "fixed" | "basic" | "extended" = verb === "fgrep" ? "fixed" : verb === "egrep" || rg ? "extended" : "basic";
  let ignoreCase = false;
  let smart = false;
  let word = false;
  let recursive = rg || verb === "git-grep";
  const include: string[] = [];
  const positional: string[] = [];
  let pattern: string | null = null;
  let rest = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (rest || !a.startsWith("-") || a === "-") {
      positional.push(a);
      continue;
    }
    if (a === "--") {
      rest = true;
      continue;
    }
    if (a.startsWith("--")) {
      const [name, inline] = a.split("=", 2) as [string, string | undefined];
      const value = () => inline ?? args[++i];
      if (["--recursive", "--dereference-recursive"].includes(name)) recursive = true;
      else if (["--line-number", "--with-filename", "--no-messages", "--no-heading", "--heading", "--color", "--colour", "--binary-files", "--no-ignore-vcs", "--hidden"].includes(name)) {
        if ((name === "--color" || name === "--colour" || name === "--binary-files") && inline === undefined) i++;
      } else if (name === "--ignore-case") ignoreCase = true;
      else if (name === "--smart-case") smart = true;
      else if (name === "--word-regexp") word = true;
      else if (name === "--fixed-strings") syntax = "fixed";
      else if (name === "--extended-regexp" || name === "--perl-regexp") syntax = "extended";
      else if (name === "--include" || name === "--glob") {
        const g = value();
        if (!g || g.startsWith("!")) return null;
        include.push(g);
      } else if (name === "--type") {
        const t = TYPES[value() ?? ""];
        if (!t) return null;
        include.push(...t);
      } else if (name === "--regexp") pattern = value() ?? null;
      else if (/^--(after|before)?-?context$/.test(name)) {
        if (inline === undefined) i++;
      } else return null;
      continue;
    }
    // A cluster of short flags, `-rniE`, or one taking a value (`-A 3`, `-A3`, `-e pat`, `-g '*.ts'`).
    const chars = a.slice(1);
    for (let j = 0; j < chars.length; j++) {
      const c = chars[j]!;
      const attached = chars.slice(j + 1);
      const take = () => (attached ? ((j = chars.length), attached) : args[++i]);
      if ("rR".includes(c)) recursive = true;
      else if ("nHsIh".includes(c)) {
        // numbers, filenames, silence, binary files: grep's output shape, which sgx has anyway
      } else if (c === "i") ignoreCase = true;
      else if (c === "S" && rg) smart = true;
      else if (c === "w") word = true;
      else if (c === "F") syntax = "fixed";
      else if (c === "E" || c === "P") syntax = "extended";
      else if ("ABC".includes(c)) {
        const v = take();
        if (v === undefined || !/^\d+$/.test(v)) return null;
      } else if (c === "e") pattern = take() ?? null;
      else if ((c === "g" && rg) || (c === "t" && rg)) {
        const v = take();
        if (!v || v.startsWith("!")) return null;
        if (c === "g") include.push(v);
        else if (TYPES[v]) include.push(...TYPES[v]!);
        else return null;
      } else return null;
    }
  }
  if (pattern === null) pattern = positional.shift() ?? null;
  if (!pattern) return null;
  // grep with no path and no -r reads stdin, not the repository.
  if (positional.length === 0 && !recursive) return null;
  if (pattern.startsWith("-")) return null;
  let query: string | null;
  if (syntax === "fixed" || !META.test(pattern)) query = literal(pattern);
  else {
    const js = syntax === "basic" ? breToJs(pattern) : ereToJs(pattern);
    query = js === null ? null : `/${js}/`;
  }
  if (query === null) return null;
  // grep and rg are case-sensitive unless told; rg -S is smart case, which sgx has as its default.
  const caseSensitive = ignoreCase ? false : smart ? undefined : true;
  return { query, paths: positional, caseSensitive, word, include };
}

const sq = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

/** The note a rewritten call's output starts with: the agent should know whose output it reads. */
const noteFor = (what: string): string => `(answered by ${what})`;

const SEARCH_NOTE = "sgx search: hits grouped by enclosing symbol, line numbers left; a short symbol comes back whole";

/** `sgx search` as a shell command, run from anywhere: `--root` pins the repository. */
function searchCommand(cli: string[], root: string, plan: SearchPlan, rels: string[]): string {
  const flags = [
    ...(plan.caseSensitive === true ? ["--case-sensitive"] : plan.caseSensitive === false ? ["--ignore-case"] : []),
    ...(plan.word ? ["--word"] : []),
    ...(plan.include.length ? ["--include", plan.include.join(",")] : []),
    ...(plan.limit ? ["--limit", String(plan.limit)] : []),
  ];
  return [...cli, "search", "--root", root, ...flags, plan.query, ...rels.filter((r) => r !== "")].map(sq).join(" ");
}

/** Lines a `sed -n 'a,bp'`, `head -n N` or `tail -n N` read asks for; null when it cannot tell. */
export function spanOfShellRead(words: string[]): { span: number; file: string } | null {
  const [verb = "", ...args] = words;
  const v = verb.split("/").pop()!;
  const files = args.filter((a) => !a.startsWith("-") && !/^\d+$/.test(a));
  if (v === "sed") {
    if (!args.includes("-n")) return null;
    const script = files[0] ?? "";
    const m = /^(\d+),(\d+)p$/.exec(script) ?? /^(\d+)p$/.exec(script);
    const file = files[1];
    if (!m || !file) return null;
    return { span: m[2] ? Number(m[2]) - Number(m[1]) + 1 : 1, file };
  }
  if (v === "head" || v === "tail") {
    const i = args.findIndex((a) => a === "-n" || /^-n?\d+$/.test(a));
    const n = i < 0 ? 10 : args[i] === "-n" ? Number(args[i + 1]) : Number(args[i]!.replace(/^-n?/, ""));
    const file = args.filter((a, k) => !a.startsWith("-") && !(args[k - 1] === "-n"))[0];
    return file && Number.isFinite(n) ? { span: n, file } : null;
  }
  return null;
}

/**
 * Decide a shell line. Rewritten: one search (after any `cd`s, optionally `| head -N`) over
 * indexed files, and a whole read of a long file (its outline instead). Answered in place, as the
 * classic guard denies it: a listing (`ls`, `find`, `tree`) whose files come back in the denial.
 * Everything else runs.
 */
export function decideShell(command: string, root: string, index: CodeIndex, cli: string[], cwd = root, count?: CountHits, siblings?: Siblings): TransparentDecision {
  const segs = segments(command).map((s) => Object.assign(s.filter((w) => !/^\d?>(\/dev\/null|&\d)$/.test(w)), { piped: s.piped }));
  let base = cwd;
  let i = 0;
  for (; i < segs.length && segs[i]![0] === "cd"; i++) base = resolve(base, segs[i]![1] ?? root);
  const rest = segs.slice(i);
  if (rest.length === 0 || rest.length > 2) return { action: "allow" };
  const [first, second] = rest as [string[], (string[] & { piped?: boolean }) | undefined];
  // `| head -20` caps the hits; any other second command means the output is not the agent's to read raw.
  let limit: number | undefined;
  if (second) {
    const cap = second.piped && second[0] === "head" ? (/^-n?(\d+)$/.exec(second[1] ?? "") ?? (second[1] === "-n" ? /^(\d+)$/.exec(second[2] ?? "") : null)) : null;
    if (!cap) return { action: "allow" };
    limit = Number(cap[1]);
  }
  const plan = planSearch(first);
  if (plan) {
    const paths = plan.paths.length ? plan.paths : ["."];
    if (paths.some((p) => /[*?[{]/.test(p))) return { action: "allow" };
    // One rewrite names one repository: a sibling's path is searched with its root pinned.
    const places = paths.map((p) => placePath(root, index, base, p, siblings));
    if (places.some((p) => p === null)) return { action: "allow" };
    if (!places.some((p) => touchesCode(p!.index, p!.rel, true) || p!.index.doc?.(p!.rel) != null)) return { action: "allow" };
    if (new Set(places.map((p) => p!.root)).size > 1) return { action: "allow" };
    const at = places[0]!;
    const rels = places.map((p) => p!.rel);
    // A small search runs raw: only a large one is worth replacing. The counter is bound to the
    // repository that answers, so a sibling counts against its own graph.
    const searchDecision = (c: CountHits | undefined): TransparentDecision => {
      const cap = Math.min(limit ?? Infinity, c ? c(plan, rels) : Infinity);
      if (cap <= searchHitsThreshold()) return { action: "allow" };
      const text = noteFor(SEARCH_NOTE);
      return { action: "rewrite", reason: text, command: `printf '%s\\n' ${sq(text)}; ${searchCommand(cli, at.root, { ...plan, ...(limit ? { limit } : {}) }, rels)}` };
    };
    if (at.root === root) return searchDecision(count);
    const own = graphCounter(at.root);
    try {
      return searchDecision(own);
    } finally {
      own.close();
    }
  }
  const verb = (first[0] ?? "").split("/").pop()!;
  // A listing over indexed code is answered in place, exactly as the classic guard denies it:
  // the files come back in the denial, in the same turn. `find`'s `-name` filters, but its walk
  // stays deep; a sibling repository's path is answered from that repository's graph.
  if (whatOf(verb) === "list") {
    const parsed = pathsOf(verb, first.slice(1));
    if (parsed) {
      const nameAt = first.findIndex((a) => a === "-name" || a === "-iname");
      // The value arrives as the shell read it; strip the quotes a glob would otherwise match.
      // `-name` matches basenames at any depth, so the glob is rooted to walk.
      const raw = nameAt >= 0 ? (first[nameAt + 1] ?? null) : null;
      const pattern = raw ? `**/${raw.replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1")}` : parsed.pattern;
      const deep = verb === "find" || verb === "tree";
      const files = (parsed.paths.length ? parsed.paths : ["."])
        .map((p) => placePath(root, index, base, p, siblings))
        .filter((at): at is Place => at !== null && touchesCode(at.index, at.rel, true))
        .map((at) => listing(at.index, at.rel, at.sibling ? at.shown : at.rel, pattern, deep))
        .filter((x): x is string => x !== null);
      if (files.length) {
        const note = `${verb} was answered by sgx's file listing (paths and line counts, straight from the graph). Nothing else to run for it.`;
        return { action: "deny", reason: `${note}\n\n${files.join("\n\n")}` };
      }
    }
    return { action: "allow" };
  }
  if (second) return { action: "allow" };
  // A whole read of a long file becomes its outline; a short one, or a small range, runs.
  const range = spanOfShellRead(first);
  const file = verb === "cat" && first.length === 2 ? first[1]! : range && range.span > RANGE_LINES ? range.file : null;
  if (!file) return { action: "allow" };
  const rel = repoRelative(root, base, file);
  if (rel === null) return { action: "allow" };
  const lines = index.file(rel) ?? index.doc?.(rel) ?? null;
  if (lines === null || lines <= TRANSPARENT_READ_LINES) return { action: "allow" };
  const text = `(answered by sgx outline: the file is ${lines} lines; read the part you need with \`sed -n 'a,bp'\`, at most ${RANGE_LINES} lines, or a ranged Read)`;
  return { action: "rewrite", reason: text, command: `printf '%s\\n' ${sq(text)}; ${[...cli, "outline", "--root", root, rel].map(sq).join(" ")}` };
}

/**
 * The built-in Grep, answered: its content mode over indexed files is run as `sgx search` here and
 * returned as the reason of a denial, since the tool itself cannot be swapped. Listing files and
 * counting are cheap already, and run.
 */
export function answerGrep(input: Record<string, unknown>, root: string, index: CodeIndex, cwd = root, contentByDefault = false, siblings?: Siblings): TransparentDecision {
  // Claude Code's Grep lists files unless asked for content; opencode's always returns lines.
  const content = input.output_mode === "content" || (input.output_mode === undefined && contentByDefault);
  if (!content || input.multiline === true) return { action: "allow" };
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  if (!pattern) return { action: "allow" };
  // A path in a registered sibling repository is answered from that repository's graph.
  const at = placePath(root, index, cwd, typeof input.path === "string" && input.path ? input.path : ".", siblings);
  if (at === null || !(touchesCode(at.index, at.rel, true) || at.index.doc?.(at.rel) != null)) return { action: "allow" };
  const js = META.test(pattern) ? ereToJs(pattern) : null;
  if (META.test(pattern) && js === null) return { action: "allow" };
  const include: string[] = [];
  const glob = typeof input.glob === "string" && input.glob ? input.glob : typeof input.include === "string" && input.include ? input.include : "";
  if (glob) {
    if (glob.startsWith("!")) return { action: "allow" };
    include.push(glob);
  }
  if (typeof input.type === "string" && input.type) {
    const t = TYPES[input.type];
    if (!t) return { action: "allow" };
    include.push(...t);
  }
  const opts: SearchOptions = {
    paths: [at.rel],
    caseSensitive: input["-i"] === true ? false : true,
    include,
    ...(typeof input.head_limit === "number" && input.head_limit > 0 ? { limit: input.head_limit } : {}),
  };
  const graph = openGraph(at.root);
  try {
    const r = searchText(graph, js === null ? literal(pattern) : `/${js}/`, opts);
    if (r.error) return { action: "allow" };
    // A small search runs as the agent asked: only a large one is worth answering differently.
    if (Math.min(r.total, opts.limit ?? Infinity) <= searchHitsThreshold()) return { action: "allow" };
    const note = `Grep was answered by ${SEARCH_NOTE}${at.sibling ? ` (in ${at.shown})` : ""}. Nothing else to run for it.`;
    return { action: "deny", reason: `${note}\n\n${renderSearch(r)}` };
  } finally {
    graph.close();
  }
}

/**
 * The built-in Glob, `ls` and `list_directory`, answered: the listing is run against the graph
 * here and returned as the reason of a denial, since the tool itself cannot be swapped — exactly
 * as Grep's content mode is. Without a pattern the answer is one level deep, like `ls`.
 */
export function answerGlob(input: Record<string, unknown>, root: string, index: CodeIndex, cwd = root, siblings?: Siblings): TransparentDecision {
  const path = typeof input.path === "string" && input.path ? input.path : ".";
  const pattern = typeof input.pattern === "string" && input.pattern ? input.pattern : null;
  const at = placePath(root, index, cwd, join(path, pattern ?? ""), siblings);
  if (at === null || !touchesCode(at.index, at.rel, true)) return { action: "allow" };
  const files = listing(at.index, at.rel, at.sibling ? at.shown : at.rel, pattern);
  if (!files) return { action: "allow" };
  const note = `Glob was answered by sgx's file listing (paths and line counts, straight from the graph). Nothing else to run for it.`;
  return { action: "deny", reason: `${note}\n\n${files}` };
}

/**
 * One tool call, decided in transparent mode. Reads keep the classic rules above
 * TRANSPARENT_READ_LINES; searches are rewritten or answered; the rest runs.
 */
export function decideTransparent(tool: string, input: Record<string, unknown>, call: GuardCall, root: string, opts: { cli: string[]; cwd?: string; reads?: ReadTally; mode?: string; grepContent?: boolean; wide?: boolean }): TransparentDecision {
  if (guardMode(opts.mode) === "off") return { action: "allow" };
  const cwd = opts.cwd ?? root;
  if (call.kind === "read") {
    if (!call.ranged && call.path) {
      const index = openIndex(root);
      try {
        const rel = index ? repoRelative(root, cwd, call.path) : null;
        const lines = rel === null || !index ? null : (index.file(rel) ?? index.doc?.(rel) ?? null);
        // A wide session (auto mode) knows `sgx show`, so the classic threshold applies there.
        if (lines === null || lines <= (opts.wide ? READ_LINES : TRANSPARENT_READ_LINES)) return { action: "allow" };
        const outline = index!.outline?.(rel!) ?? [];
        const way = opts.wide
          ? `read the part you need: \`${opts.cli.join(" ")} show @handle\` for a symbol from the outline below, or a ranged Read (offset/limit, at most ${RANGE_LINES} lines).`
          : `read the part you need with a ranged Read (offset/limit, at most ${RANGE_LINES} lines).`;
        return { action: "deny", reason: [`${call.path} is ${lines} lines: ${way}`, ...(outline.length ? ["Its outline:", ...outline] : [])].join("\n") };
      } finally {
        index?.close();
      }
    }
    return guard(root, call, { cli: opts.cli.join(" "), cwd, ...(opts.mode ? { mode: guardMode(opts.mode) } : {}), ...(opts.reads ? { reads: opts.reads } : {}) });
  }
  if (call.kind !== "shell" && !(call.kind === "search" && tool.toLowerCase() === "grep") && call.kind !== "glob") return { action: "allow" };
  const index = openIndex(root);
  if (!index) return { action: "allow" };
  const sibs = openSiblings(root);
  try {
    if (call.kind === "glob") return answerGlob(input, root, index, cwd, sibs.siblings);
    if (call.kind === "search") return answerGrep(input, root, index, cwd, opts.grepContent, sibs.siblings);
    const count = graphCounter(root);
    try {
      return call.command ? decideShell(call.command, root, index, opts.cli, cwd, count, sibs.siblings) : { action: "allow" };
    } finally {
      count.close();
    }
  } catch {
    return { action: "allow" };
  } finally {
    index.close();
    sibs.close();
  }
}
