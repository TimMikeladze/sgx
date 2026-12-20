/**
 * The context pack `UserPromptSubmit` adds (docs/v2/prompt-context.md): what the index already knows
 * about a request, so the agent can answer or start editing without searching first. Named code with
 * every use, the symbols that match the request with their bodies, the files it names and the
 * commits it asks about, under a character budget. A request the index has nothing confident for
 * gets one-line pointers or nothing.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { gitSync } from "../git/git.ts";
import { durationPhrases } from "../search/expand.ts";
import { identifiers, lineStems, queryTerms } from "../search/terms.ts";
import type { Embedder } from "../search/vectors.ts";
import { find, sourceLines, type FindHit } from "./find.ts";
import type { Note } from "./notes.ts";

export interface PackOptions {
  notes?: Note[];
  /** Embeds the request; a function is called only when the request has something to search for. */
  embedder?: Embedder | null | (() => Promise<Embedder | null>);
  /** Characters, about four to a token. */
  budget?: number;
  /** Symbols already shown in this session; they aren't sent again. */
  shown?: (key: string) => boolean;
}

export interface Pack {
  text: string;
  /** Files the text quotes lines from; the hook re-reads any that changed since the last index pass. */
  paths: string[];
  /** Handles of the symbols the text shows, for the session ledger. */
  keys: string[];
  /** The sections the text has: `named`, `matches` (bodies), `pointers` (one line each), `files`, `history`, `unplaced`. */
  sections: string[];
}

const TEST_PATH = /(^|\/)(tests?|__tests__|spec|fixtures?|e2e)\/|\.(test|spec)\.[a-z]+$/;
/** Questions about history, not requests that mention a commit (`run the tests and commit`). */
const HISTORY = /\b(which|what|whose) (commit|change|pr)s?\b|\bwho (wrote|added|changed|introduced|made|removed)\b|\bwhen (was|were|did|has)\b|\bwhy (is|was|does|did|do)\b|\b(history|blame)\b/i;
/** Words a history question uses that every commit could match. */
const HISTORY_STOP = new Set("commit commits committed change changes changed added add introduced history blame sha short author which when why who wrote made removed".split(" "));
/** A body this short is shown whole; longer ones get the lines around the request's words. */
const WHOLE_BODY = 40;
const USES_SHOWN = 24;
/**
 * Words that say what to do in the session rather than what the code is about (`run the tests and
 * commit`, `fix the lint errors`). A request needs two words besides these before the index is
 * searched for it, and three before bodies are shown.
 */
const ACTION = new Set(
  "run rerun test tests testing commit push pull merge rebase fix fixes error errors fail fails failing failed lint build builds faster slower undo revert redo change changes changed last again please thanks thank good great looks look nice yes yeah okay continue write message add remove delete rename variable clearer cleaner clean code work works working try update check sure done next step steps keep going stop wait explain".split(" "),
);

interface Sym {
  id: number;
  handle: string;
  name: string;
  qualname: string;
  kind: string;
  path: string;
  start_line: number;
  end_line: number;
  doc: string;
}

/** Lines `from`..`to` with their numbers, indentation kept. */
function numbered(lines: string[], from: number, to: number): string[] {
  const out: string[] = [];
  for (let n = from; n <= Math.min(to, lines.length); n++) out.push(`${String(n).padStart(5)}  ${(lines[n - 1] ?? "").trimEnd().slice(0, 200)}`);
  return out;
}

/** The whole body when short; else its first lines and a window around the line with most request words. */
function bodyLines(lines: string[], start: number, end: number, stems: string[], window = 12, focus?: { line: number; end: number }, whole = WHOLE_BODY, exact: string[] = []): string[] {
  if (end - start + 1 <= whole) return numbered(lines, start, end);
  let best = -1;
  let bestScore = 0;
  // `86_400_000` and `86400000` are the same number to the request.
  const digits = (l: string) => l.replace(/(\d)_(?=\d)/g, "$1");
  const spelled = exact.length && lines.slice(start, end).some((l) => exact.some((t) => digits(l).includes(t)));
  const [from0, to0] = focus && !spelled ? [focus.line, focus.end] : [start + 1, end];
  for (let n = from0; n <= Math.min(to0, lines.length); n++) {
    const l = (lines[n - 1] ?? "").toLowerCase();
    // A value the request spells out (`two days` as `86_400_000`) marks the line over any word count.
    const s = stems.filter((t) => l.includes(t)).length + 10 * exact.filter((t) => digits(l).includes(t)).length;
    if (s > bestScore) (best = n), (bestScore = s);
  }
  if (best < 0 && focus) best = focus.line + Math.floor(window / 2);
  const head = numbered(lines, start, start + 3);
  if (best < 0) return [...head, "  …"];
  const from = Math.max(start + 4, best - Math.floor(window / 2));
  const to = Math.min(end, from + window - 1);
  return [...head, ...(from > start + 4 ? ["  …"] : []), ...numbered(lines, from, to), ...(to < end ? ["  …"] : [])];
}

/** How many of the request's words a search row holds. */
export function coverage(graph: Graph, key: string, terms: string[]): number {
  if (!terms.length) return 0;
  const text = graph.stmt<{ t: string }, [string]>("SELECT lower(f.name || ' ' || f.doc || ' ' || f.body) AS t FROM search_docs d JOIN search_fts f ON f.rowid = d.id WHERE d.key = ?").get(key)?.t ?? "";
  return terms.filter((t) => {
    const stem = t.replace(/(ings?|ed|es|s|er|ly)$/, "");
    return text.includes(stem.length >= 3 ? stem : t);
  }).length;
}

/** Names the prompt uses for code: camelCase and snake_case words, and `backticked` or call-like ones the index has. */
function namedCode(graph: Graph, prompt: string): Sym[] {
  const candidates = new Set(identifiers(prompt));
  for (const m of prompt.matchAll(/`([A-Za-z_$][\w$.]*)(?:\(\))?`|\b([A-Za-z_$][\w$]*)\(\)/g)) candidates.add((m[1] ?? m[2])!);
  // `rename login to signIn` names `login`, though a plain word isn't otherwise taken for code.
  const renamed = RENAME.exec(prompt)?.[1];
  if (renamed) candidates.add(renamed);
  const bySym = graph.stmt<Sym, [string, string]>(
    `SELECT s.id, s.handle, s.name, s.qualname, s.kind, f.path, s.start_line, s.end_line, s.doc
     FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE (s.name = ? OR s.qualname = ?) AND f.source_id IS NULL AND s.kind NOT IN ('module','key','section','element','selector','property')
     ORDER BY s.exported DESC, length(f.path) LIMIT 6`,
  );
  const out: Sym[] = [];
  for (const name of candidates) {
    const defs = bySym.all(name, name);
    const code = defs.filter((d) => !TEST_PATH.test(d.path));
    out.push(...(code.length ? code : defs).slice(0, 2));
    if (out.length >= 4) break;
  }
  return out;
}

interface Use {
  path: string;
  line: number;
  qualname: string | null;
}

/**
 * Where a symbol is used. A name defined once is looked up by name in `refs`, which sees every
 * mention; a name defined in several places (`add`, `get`) only through resolved edges.
 */
function usesOf(graph: Graph, s: Sym): Use[] {
  const defs = graph.stmt<{ n: number }, [string]>("SELECT count(*) AS n FROM symbols WHERE name = ? AND kind NOT IN ('module','key','section','element','selector','property')").get(s.name)!.n;
  const rows =
    defs > 1
      ? graph
          .stmt<Use, [number]>(
            `SELECT f.path, e.line, src.qualname FROM edges e JOIN symbols src ON src.id = e.src JOIN files f ON f.id = src.file_id
             WHERE e.dst = ? AND e.kind IN ('calls','references','extends','implements') AND e.confidence >= 0.5 ORDER BY f.path, e.line`,
          )
          .all(s.id)
      : graph
          .stmt<Use, [string]>(
            `SELECT f.path, r.line, s.qualname FROM refs r JOIN files f ON f.id = r.file_id LEFT JOIN symbols s ON s.id = r.from_symbol_id
             WHERE r.name = ? AND r.kind IN ('call','reference','extends','implements') ORDER BY f.path, r.line`,
          )
          .all(s.name);
  return rows.filter((u) => !(u.path === s.path && u.line >= s.start_line && u.line <= s.end_line));
}

/** With `headerOnly` (a rename, whose mentions are listed apart) each symbol is one line. */
function namedSection(graph: Graph, syms: Sym[], stems: string[], headerOnly = false): string[] {
  const out: string[] = [];
  for (const s of syms) {
    const lines = sourceLines(graph.root, s.path);
    out.push(`${s.qualname}: ${s.kind} at ${s.path}:${s.start_line}-${s.end_line}${s.doc ? `. ${s.doc.replace(/\s+/g, " ").slice(0, 200)}` : ""}`);
    if (headerOnly) continue;
    out.push(...bodyLines(lines, s.start_line, s.end_line, stems, 8));
    const all = usesOf(graph, s);
    const code = all.filter((u) => !TEST_PATH.test(u.path));
    const tests = all.filter((u) => TEST_PATH.test(u.path));
    if (code.length) {
      out.push(`  used at (${code.length}${tests.length ? `; and ${tests.length} in ${new Set(tests.map((t) => t.path)).size} test files` : ""}):`);
      for (const u of code.slice(0, USES_SHOWN)) out.push(`    ${u.path}:${u.line}${u.qualname ? ` in ${u.qualname}` : ""}`);
      if (code.length > USES_SHOWN) out.push(`    … ${code.length - USES_SHOWN} more`);
    } else if (tests.length) out.push(`  used only in tests: ${[...new Set(tests.map((t) => t.path))].slice(0, 6).join(", ")}`);
    else out.push("  no uses in the index");
  }
  return out;
}

/** `rename foo to bar`, `rename \`foo()\` as bar`. */
const RENAME = /\brename\s+(?:the\s+\w+\s+)?`?([A-Za-z_$][\w$]*)(?:\(\))?`?\s+(?:to|as|into)\s+`?([A-Za-z_$][\w$]*)/i;
const MENTIONS_SHOWN = 40;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|vue|svelte|scala|dart|exs?)$/;

/** `git grep -w` lines for a name; null outside git. */
function mentions(root: string, name: string): { path: string; line: number; text: string }[] | null {
  const r = gitSync(root, ["grep", "--untracked", "-n", "-w", "-I", "-F", "-e", name]);
  if (r.code > 1) return null;
  const out: { path: string; line: number; text: string }[] = [];
  for (const l of r.stdout.split("\n")) {
    const m = /^(.*?):(\d+):(.*)$/.exec(l);
    if (m) out.push({ path: m[1]!, line: Number(m[2]), text: m[3]!.trim() });
  }
  return out;
}

/**
 * A rename's whole job, listed: every line with the old name, and whether the new one is taken.
 * Agents grepped for both before they edited; this is that grep, already run.
 */
function renameSection(root: string, from: string, to: string): string[] | null {
  const old = mentions(root, from);
  const taken = mentions(root, to);
  if (!old?.length || !taken) return null;
  const count = new Map<string, number>();
  for (const m of old) count.set(m.path, (count.get(m.path) ?? 0) + 1);
  const files = [...count.keys()];
  // Code first, its tests after, line by line; docs and data files as counts, since a rename may or
  // may not want them and their lines (a JSONL row) can be long.
  const code = files.filter((f) => CODE_FILE.test(f)).sort((a, b) => Number(TEST_PATH.test(a)) - Number(TEST_PATH.test(b)));
  const rest = files.filter((f) => !CODE_FILE.test(f));
  const out = [`${from}: ${old.length} lines in ${files.length} files`];
  let shown = 0;
  const unlisted: string[] = [];
  for (const f of code) {
    if (shown >= MENTIONS_SHOWN) {
      unlisted.push(f);
      continue;
    }
    out.push(`  ${f}`);
    for (const m of old.filter((x) => x.path === f).slice(0, MENTIONS_SHOWN - shown)) {
      shown++;
      out.push(`    ${m.line}  ${m.text.slice(0, 140)}`);
    }
  }
  const counted = [...unlisted, ...rest];
  if (counted.length) {
    const names = counted.slice(0, 10).map((f) => `${f} (${count.get(f)})`);
    out.push(`  also in ${names.join(", ")}${counted.length > 10 ? `, and ${counted.length - 10} more files` : ""}`);
  }
  const takenFiles = [...new Set(taken.map((m) => m.path))];
  out.push(takenFiles.length ? `${to}: already appears in ${takenFiles.slice(0, 6).join(", ")}` : `${to}: appears nowhere yet`);
  // The list is the whole grep, so the files needn't be read first. BSD sed has no `\b`, and agents
  // that reached for `sed -i 's/\bold\b/…/'` retried once it failed; perl works on both.
  const listed = code.filter((f) => !unlisted.includes(f));
  if (listed.length && /^[\w$]+$/.test(from) && /^[\w$]+$/.test(to)) {
    const q = (f: string) => (/^[\w./@-]+$/.test(f) ? f : `'${f.replace(/'/g, `'\\''`)}'`);
    out.push(`This is every line. To rename them in the code files listed: perl -pi -e 's/\\b${from.replace(/\$/g, "\\$")}\\b/${to.replace(/\$/g, "\\$")}/g' ${listed.map(q).join(" ")}`);
  }
  return out;
}

/** A request to change code rather than a question about it: no question mark, and a verb that asks for a change. */
export function editing(prompt: string): boolean {
  if (/\?/.test(prompt) || /^\s*(?:where|what|which|how|why|who|when|is|are|does|do|can|explain|show|list|find)\b/i.test(prompt)) return false;
  return /\b(?:fix|make|change|add|remove|delete|implement|update|refactor|rename|replace|move|support|handle|write|drop|stop|let|allow|keep)\b/i.test(prompt);
}

/** Files a request can name as values: what a command wrote, what a name should become. */
const VALUE_FILE = /(?:^|[\s(`'"])((?:[\w.@-]*\/)*[\w@-][\w.@-]*\.(?:md|mdx|txt|json|ya?ml|toml|csv|log|html|css|[cm]?[jt]sx?|py|rs|go))(?=[\s).,:;`'"]|$)/g;

/**
 * The request as the search sees it: quoted strings and file names the index doesn't have are
 * example values (`"Don't retry store.set"` writes `don-t-retry-store-set.md`), and their words
 * outvote the ones about the code. A quoted string the index holds stays, so asking where a message is
 * printed still finds it.
 */
export function searchable(graph: Graph, prompt: string): string {
  const inIndex = graph.stmt<{ n: number }, [string]>("SELECT 1 AS n FROM search_fts WHERE search_fts MATCH ? LIMIT 1");
  const known = graph.stmt<{ n: number }, [string, string]>("SELECT 1 AS n FROM files WHERE (path = ? OR path LIKE '%/' || ?) AND source_id IS NULL LIMIT 1");
  let out = prompt.replace(/"([^"\n]{1,200})"|\u201c([^\u201d\n]{1,200})\u201d/g, (all, a?: string, b?: string) => {
    const words = (a ?? b ?? "").split(/[^A-Za-z0-9_]+/).filter(Boolean);
    if (!words.length) return " ";
    try {
      return inIndex.get(`"${words.join(" ")}"`) ? all : " ";
    } catch {
      return " ";
    }
  });
  out = out.replace(VALUE_FILE, (all, file: string) => {
    const path = file.replace(/^\.\//, "");
    return known.get(path, path) ? all : all.slice(0, all.length - file.length);
  });
  return out;
}

/** Short labels with a digit (`v2`, `s3`, `p0`): names people give a version, phase or stage of the work. */
const LABEL = /\b[a-z]{1,3}\d{1,2}\b/gi;

/**
 * Labels the request uses that no file path segment or symbol name in the index holds. Such a label
 * names work, not code (a redesign, a phase), and matches on the request's other words are guesses.
 */
export function unplacedLabels(graph: Graph, prompt: string): string[] {
  const labels = [...new Set([...prompt.matchAll(LABEL)].map((m) => m[0].toLowerCase()))].slice(0, 3);
  if (!labels.length) return [];
  const paths = graph.stmt<{ path: string }, [string]>("SELECT path FROM files WHERE source_id IS NULL AND lower(path) LIKE '%' || ? || '%' LIMIT 200");
  const sym = graph.stmt<{ n: number }, [string, string]>("SELECT 1 AS n FROM symbols WHERE name = ? OR name = ? LIMIT 1");
  return labels.filter((l) => {
    if (sym.get(l, l.toUpperCase())) return false;
    return !paths.all(l).some((r) => r.path.toLowerCase().split(/[^a-z0-9]+/).includes(l));
  });
}

const pointer = (h: FindHit): string =>
  h.kind === "file" ? `${h.path}  file${h.doc ? `; defines ${h.doc}` : ""}` : `${h.path}:${h.line}-${h.end}  ${h.kind} ${h.qualname}${h.callers ? `  ${h.callers} caller${h.callers === 1 ? "" : "s"}` : ""}${h.doc ? `. ${h.doc.slice(0, 160)}` : ""}`;

/**
 * The first two hits with their bodies (a file with its opening comment), the rest by the lines that
 * matched. With `edit`, only the first, and only the lines around the request's words: the agent
 * reads the file before changing it (Claude Code's Edit requires that), and a whole body would ride on
 * every later turn.
 */
function matchSection(graph: Graph, hits: FindHit[], stems: string[], bodies: number, edit = false, exact: string[] = []): string[] {
  if (edit) bodies = Math.min(bodies, 1);
  const out: string[] = [];
  hits.forEach((h, i) => {
    out.push(pointer(h));
    if (i >= bodies) {
      if (h.match) out.push(`  ${h.match.line}  ${h.match.text}`);
      if (h.kind === "section") {
        const best = h.excerpt.find(e => stems.some(t => e.text.toLowerCase().includes(t)));
        if (best) out.push(`  ${best.line}  ${best.text}`);
      }
      if (h.consts.length) out.push(`  ${h.consts.join("; ")}`);
      return;
    }
    if (h.kind === "file" && h.match) {
      for (const line of h.excerpt) out.push(`  ${line.line}  ${line.text}`);
      return;
    }
    if (h.kind === "file") {
      const head = graph.stmt<{ doc: string }, [string]>("SELECT f.doc FROM search_docs d JOIN search_fts f ON f.rowid = d.id WHERE d.key = ?").get(h.key)?.doc ?? "";
      if (head) out.push(`  ${head.slice(0, 600)}`);
      return;
    }
    out.push(...(edit ? bodyLines(sourceLines(graph.root, h.path), h.line, h.end, stems, 6, h.focus, 6, exact) : bodyLines(sourceLines(graph.root, h.path), h.line, h.end, stems, 12, h.focus)));
    if (h.consts.length) out.push(`  ${h.consts.join("; ")}`);
    for (const n of h.notes) out.push(`  note ${n.kind}: ${n.title}`);
  });
  return out;
}

function filesSection(graph: Graph, prompt: string, history: boolean): string[] {
  const known = graph.stmt<{ path: string }, [string]>("SELECT path FROM files WHERE path = ? AND source_id IS NULL");
  const paths = [...new Set([...prompt.matchAll(/[\w.@-]*[\w-]\/[\w./@-]+\.\w{1,6}\b/g)].map((m) => m[0].replace(/^\.\//, "")))].filter((p) => known.get(p)).slice(0, 4);
  const top = graph.stmt<{ kind: string; qualname: string; start_line: number }, [string]>(
    `SELECT s.kind, s.qualname, s.start_line FROM symbols s JOIN files f ON f.id = s.file_id LEFT JOIN symbols p ON p.id = s.parent_id
     WHERE f.path = ? AND s.kind NOT IN ('module','key','section','element','selector','property') AND (p.id IS NULL OR p.kind = 'module')
     ORDER BY s.start_line LIMIT 16`,
  );
  const commits = graph.stmt<{ sha: string; author_name: string; author_ts: number; subject: string }, [string]>(
    "SELECT c.sha, c.author_name, c.author_ts, c.subject FROM commit_files cf JOIN commits c ON c.sha = cf.sha WHERE cf.path = ? ORDER BY c.author_ts DESC LIMIT 3",
  );
  const out: string[] = [];
  for (const p of paths) {
    const syms = top.all(p);
    out.push(`${p}: ${syms.length ? syms.map((s) => `${s.qualname} ${s.start_line}`).join(", ") : "no symbols"}`);
    if (history) for (const c of commits.all(p)) out.push(`  ${commitLine(c)}`);
  }
  return out;
}

const day = (ts: number): string => new Date(ts * (ts < 1e12 ? 1000 : 1)).toISOString().slice(0, 10);
const commitLine = (c: { sha: string; author_name: string; author_ts: number; subject: string }): string => `${c.sha.slice(0, 7)} ${day(c.author_ts)} ${c.author_name}: ${c.subject}`;

/**
 * Commits that match a history question: each word the question shares with a commit's message or
 * the paths it touched counts by how few commits have it; two words at least.
 */
export function historySection(graph: Graph, prompt: string): string[] {
  const terms = queryTerms(prompt, 40).filter((t) => !HISTORY_STOP.has(t));
  if (terms.length < 2) return [];
  const commits = graph
    .stmt<{ sha: string; author_name: string; author_ts: number; subject: string; body: string; paths: string | null }, []>(
      `SELECT c.sha, c.author_name, c.author_ts, c.subject, c.body, (SELECT group_concat(path, ' ') FROM commit_files cf WHERE cf.sha = c.sha) AS paths
       FROM commits c ORDER BY c.author_ts DESC LIMIT 3000`,
    )
    .all();
  if (!commits.length) return [];
  // `switcher` should meet `switch`, `projects` meet `project`.
  const probe = (t: string): string => (t.length >= 6 ? t.slice(0, 5) : t);
  const texts = commits.map((c) => `${c.subject}\n${c.body}\n${c.paths ?? ""}`.toLowerCase());
  const weight = new Map(terms.map((t) => [t, Math.log(1 + commits.length / (1 + texts.filter((x) => x.includes(probe(t))).length))]));
  const scored = commits
    .map((c, i) => {
      const hit = terms.filter((t) => texts[i]!.includes(probe(t)));
      return { c, n: hit.length, s: hit.reduce((s, t) => s + weight.get(t)!, 0) };
    })
    .filter((x) => x.n >= 2)
    .sort((a, b) => b.s - a.s)
    .slice(0, 3);
  const files = graph.stmt<{ path: string; status: string }, [string]>("SELECT path, status FROM commit_files WHERE sha = ? ORDER BY status = 'A' DESC, insertions DESC LIMIT 6");
  return scored.map(({ c }) => {
    const f = files.all(c.sha).map((x) => `${x.status === "A" ? "added " : ""}${x.path}`);
    return `${commitLine(c)}${f.length ? `  [${f.join(", ")}]` : ""}`;
  });
}

const TITLES: Record<string, string> = {
  named: "Code the request names",
  matches: "Code that matches the request",
  pointers: "Code that may be relevant",
  files: "Files the request names",
  rename: "Where the old name appears (git grep -w, tracked and untracked files)",
  history: "Commits that match",
  unplaced: "Names the code index doesn't have",
  broad: "Whole-project request",
};
/** "start app", "run the dev server": the agent runs a command; no code answers it. */
const RUN_APP = /^\s*(?:please\s+)?(?:start|run|launch|restart|boot|spin up|open|serve)(?:\s+up)?\s+(?:the\s+|my\s+|our\s+)?(?:app|apps|server|servers|dev(?:\s+servers?)?|project|site|everything|it)\b[^?]{0,40}$/i;
/** A review or audit of everything: matches on its words ("security", "issues") pick a few files at random. */
const BROAD = /\b(?:security review|code review|(?:review|audit|analy[sz]e) (?:the |this |our |my |whole |entire )*(?:code|codebase|repo|repository|app|project)|audit|(?:are we|is (?:it|this|the app)) (?:ready|production[- ]ready|secure|safe)|production[- ]ready|ready for prod(?:uction)?|shortcomings|flaws)\b/i;
const HEAD = "sgx code index for this request. Lines are as the files are now.";

/** Of `paths`, those whose size or mtime moved since the index read them. */
export function staleFiles(graph: Graph, paths: string[]): string[] {
  const row = graph.stmt<{ size: number; mtime_ms: number }, [string]>("SELECT size, mtime_ms FROM files WHERE path = ? AND source_id IS NULL");
  return paths.filter((p) => {
    const r = row.get(p);
    try {
      const st = statSync(join(graph.root, p));
      return !r || r.size !== st.size || r.mtime_ms !== st.mtimeMs;
    } catch {
      return !!r;
    }
  });
}

/** What the index has for a request, or an empty pack when it has nothing worth the tokens. */
export async function promptContext(graph: Graph, prompt: string, opts: PackOptions = {}): Promise<Pack> {
  const budget = opts.budget ?? 5000;
  const shown = opts.shown ?? (() => false);
  const query = searchable(graph, prompt);
  const terms = queryTerms(query);
  const stems = lineStems(terms);
  const history = HISTORY.test(prompt);
  const named = namedCode(graph, prompt).filter((s) => !shown(s.handle));
  const keys = named.map((s) => s.handle);
  const sections: { name: string; lines: string[] }[] = [];
  const rn = RENAME.exec(prompt);
  const renaming = rn && named.some((s) => s.name === rn[1]) ? renameSection(graph.root, rn[1]!, rn[2]!) : null;
  if (named.length) sections.push({ name: "named", lines: namedSection(graph, named, stems, !!renaming) });
  if (renaming) sections.push({ name: "rename", lines: renaming });

  let hits: FindHit[] = [];
  let strong = false;
  const subject = terms.filter((t) => !ACTION.has(t));
  // A question about sgx itself ("how does sgx learn") is answered by sgx, not by this repository's
  // code: its other words matched unrelated files ("flesh it out" found a prompt-suggestion helper).
  // Code, not prose or config: a repository with sgx.json and a doc about its setup has no sgx code to show.
  const aboutSgx = /\bsgx\b/i.test(prompt)
    && !graph.stmt("SELECT 1 FROM symbols WHERE name LIKE '%sgx%' AND kind IN ('function','class','method','const','interface','type','enum') LIMIT 1").get();
  const runApp = RUN_APP.test(prompt);
  const broad = !runApp && !named.length && BROAD.test(prompt);
  if (broad) sections.push({ name: "broad", lines: ['No one place in the code answers this. sgx areas maps the parts of the project; sgx ask "<topic>" finds earlier reviews, decisions and sessions on a part.'] });
  if (subject.length >= 2 && !renaming && !aboutSgx && !runApp && !broad) {
    const embedder = typeof opts.embedder === "function" ? await opts.embedder() : opts.embedder;
    const r = await find(graph, query, { embedder, notes: opts.notes, limit: 10, lines: 6 });
    // Session words (`push`, `main` in "push to main") don't make a hit about the request.
    const own = (ts: string[]) => ts.filter((t) => !ACTION.has(t));
    const cov = new Map(r.hits.map((h) => [h.key, Math.max(own(h.match?.terms ?? []).length, coverage(graph, h.key, own(r.terms)))]));
    // A hit that holds one word of the request is a guess; two or more, or its name, and it is shown.
    hits = r.hits.filter((h) => !keys.includes(h.key) && !shown(h.key) && (cov.get(h.key)! >= 2 || h.via.includes("name") || h.via.includes("feedback"))).slice(0, 7);
    // "orders page" needs the orders entry point, not every page that links to it.
    const topic = /\b([\w-]+)\s+(?:page|screen|feature|route|tab)\b/i.exec(prompt)?.[1]?.toLowerCase();
    if (topic && subject.includes(topic)) {
      const direct = (h: FindHit) => queryTerms(h.path + " " + h.qualname, 64).includes(topic);
      if (hits.some(direct)) hits = hits.filter(h => direct(h) || h.via.includes("name") || h.via.includes("feedback") || cov.get(h.key)! >= 3)
        .sort((a,b) => Number(direct(b)) - Number(direct(a)));
    }
    // A request that names its code is about that code: other matches are pointers, not bodies.
    strong = !named.length && subject.length >= 3 && hits.slice(0, 3).some((h) => cov.get(h.key)! >= 3);
    if (named.length) hits = hits.slice(0, 3);
    keys.push(...hits.map((h) => h.key));
  }
  const unplaced = named.length ? [] : unplacedLabels(graph, prompt);
  if (unplaced.length) {
    // The other words matched code by chance (`delete everything that isn't v2` found every delete dialog).
    hits = [];
    keys.length = 0;
    sections.push({ name: "unplaced", lines: unplaced.map((l) => `${l}: no file path or symbol name has it. If it names a feature, a version of the work or an earlier decision, run sgx ask "${l}" before searching: it reads notes, commits and past agent sessions.`) });
  }
  const files = filesSection(graph, prompt, history);
  if (files.length) sections.push({ name: "files", lines: files });
  if (history) {
    const commits = historySection(graph, prompt);
    if (commits.length) sections.push({ name: "history", lines: commits });
  }
  const render = (extra: { name: string; lines: string[] } | null): string =>
    [HEAD, ...[...sections.slice(0, 1), ...(extra ? [extra] : []), ...sections.slice(1)].map((s) => [`## ${TITLES[s.name]}`, ...s.lines].join("\n"))].join("\n");
  // The matches go after named code; over budget they lose their bodies, then go.
  const tries: ({ name: string; lines: string[] } | null)[] = [];
  if (hits.length && strong) tries.push({ name: "matches", lines: matchSection(graph, hits, stems, 2, editing(prompt), durationPhrases(query).filter((v) => /^\d+$/.test(v))) });
  if (hits.length) {
    const compact = hits.map(h => {
      const line = h.match ?? (h.kind === "section" ? h.excerpt.find(e => stems.some(t => e.text.toLowerCase().includes(t))) : undefined);
      return [pointer(h), line && `  ${line.line}  ${line.text.slice(0, 240)}`, ...h.consts].filter(Boolean).join("\n");
    });
    tries.push({ name: "pointers", lines: compact }, { name: "pointers", lines: hits.map(pointer) });
  }
  tries.push(null);
  for (const extra of tries) {
    if (!sections.length && !extra) break;
    const text = render(extra);
    if (text.length <= budget || extra === null) {
      const names = [...sections.map((s) => s.name), ...(extra ? [extra.name] : [])];
      const paths = [...new Set([...named.map((s) => s.path), ...(extra ? hits.map((h) => h.path) : [])])];
      return { text: text.slice(0, budget), paths, keys: extra ? keys : named.map((s) => s.handle), sections: names };
    }
  }
  return { text: "", paths: [], keys: [], sections: [] };
}
