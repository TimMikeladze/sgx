/**
 * Agent-host hooks for v2 (docs/v2/design.md, "Agent contract"). One entry point reads the hook's
 * JSON from stdin and answers with `additionalContext` or nothing. It never denies, rewrites or
 * delays a tool call, and a repository with no notes and no other agents adds zero tokens. A search
 * an agent runs with guessed words (`Grep`, or `rg`/`grep` in the shell) also gets the top symbols
 * sgx's index has for those words (docs/v2/agent-speed.md), once per set of words. A prompt gets
 * what the index has for the request (docs/v2/prompt-context.md): the code it names with every use,
 * the code that matches it, and the commits it asks about.
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { relayStart, relayTouch } from "./relay.ts";
import { promptBrief, ShownLedger, startBrief, touchBrief } from "./brief.ts";
import { TOUCH_MATCHER } from "./init.ts";
import { readNotes } from "./notes.ts";
import { find, renderFind } from "./find.ts";
import { identifiers, queryTerms } from "../search/terms.ts";
import { hasVectors, loadEmbedder, vectorsEnabled } from "../search/vectors.ts";
import { repoPath as localPath } from "./paths.ts";
import { offeredTools } from "./tools.ts";
import { coverage, promptContext, staleFiles } from "./context.ts";
import { readFileSync } from "node:fs";
import { readSessions } from "./sessions.ts";
import { learn, localDrafts } from "./learn.ts";
import { recordLookup, recordEdit } from "./feedback.ts";
import { olderSgxNotice } from "./older.ts";

export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  source?: string;
}

export interface HookOutput {
  systemMessage?: string;
  hookSpecificOutput: { hookEventName: string; additionalContext: string };
}

const TOUCH_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch", "Bash", "Grep"]);
/** Searches per session that get sgx's matches; past this the agent has what it needs or isn't reading them. */
const SEARCHES_MAX = 4;
const GREP_COMMANDS = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack"]);
/** Flags of rg and grep that take a value as the next word; the pattern is the first word that is neither. */
const VALUE_FLAGS = new Set(["-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "-A", "-B", "-C", "--after-context", "--before-context", "--context", "-m", "--max-count", "-M", "--max-columns", "-j", "--threads", "-d", "--max-depth", "--max-filesize", "-E", "--encoding", "-r", "--replace", "--sort", "--sortr", "--color", "--colors", "--type-add", "--pre", "--pre-glob", "--include", "--exclude", "--exclude-dir", "-f", "--file", "--context-separator", "--path-separator"]);
/** Files one shell command can bring notes for; `cat $(git ls-files)` must not flood the context. */
const SHELL_PATHS_MAX = 8;
const PATCH_FILE = /\*\*\* (?:Add|Update|Delete) File: ([^\n]+)/g;

/** The files a tool call opens or changes: `file_path`, or every file named in a Codex patch. */
export function touchedPaths(input: Record<string, unknown> | undefined): string[] {
  const direct = String(input?.file_path ?? input?.notebook_path ?? "");
  if (direct) return [direct];
  const patch = [input?.patch, input?.input, input?.command].find((v) => typeof v === "string") as string | undefined;
  return patch ? [...patch.matchAll(PATCH_FILE)].map((m) => m[1]!.trim()) : [];
}

/** Shell words of a command: quotes and backslashes honoured, operators and substitutions split off. */
export function shellWords(command: string): string[] {
  const words: string[] = [];
  let cur = "";
  let quote: string | null = null;
  const flush = () => {
    if (cur) words.push(cur);
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i];
      else cur += c;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "\\" && i + 1 < command.length) cur += command[++i];
    else if (/[\s;|&()<>`$]/.test(c)) flush();
    else cur += c;
  }
  flush();
  return words;
}

/**
 * The repository files a shell command names: `cat src/a.ts`, `sed -n '1,40p' src/a.ts`, `rg x src/a.ts`.
 * A word counts when it is an existing file inside the repository, relative to the command's cwd;
 * `path:12` and `--file=path` count as `path`. Directories, globs and missing paths don't.
 */
export function shellPaths(command: string, cwd: string, root: string): string[] {
  const out: string[] = [];
  for (let word of shellWords(command)) {
    if (word.startsWith("-")) {
      const eq = word.indexOf("=");
      if (eq < 0) continue;
      word = word.slice(eq + 1);
    }
    word = word.replace(/(?::\d+){1,2}$/, "");
    if (!word || /[*?[\]{}]/.test(word)) continue;
    const abs = isAbsolute(word) ? word : join(cwd, word);
    try {
      if (!statSync(abs).isFile()) continue;
    } catch {
      continue;
    }
    const path = repoPath(root, abs);
    if (!path || path.startsWith("..") || isAbsolute(path) || path.startsWith(".git/") || out.includes(path)) continue;
    out.push(path);
    if (out.length >= SHELL_PATHS_MAX) break;
  }
  return out;
}

/**
 * The patterns of the `rg`/`grep`/`git grep` calls in a shell command: `-e`/`--regexp` values, else
 * the first word after the command that isn't a flag or a flag's value. A word holding a whole command
 * (`zsh -lc "rg -n x src"`) is read too.
 */
export function grepPatterns(command: string): string[] {
  const out: string[] = [];
  const scan = (words: string[], piped: boolean): void => {
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (/\s/.test(w)) {
        out.push(...grepPatterns(w));
        continue;
      }
      const base = w.split("/").pop()!;
      const isGrep = GREP_COMMANDS.has(base) || (base === "git" && words[i + 1] === "grep");
      // `bun test | grep -E "fail|pass"` filters output; it isn't looking for code.
      if (!isGrep || (piped && i === 0)) continue;
      let j = base === "git" ? i + 2 : i + 1;
      let found: string | null = null;
      for (; j < words.length; j++) {
        const a = words[j]!;
        if (a === "-e" || a === "--regexp") {
          if (words[j + 1]) out.push(words[++j]!);
          found = found ?? "";
          continue;
        }
        if (a.startsWith("--regexp=")) {
          out.push(a.slice(9));
          found = found ?? "";
          continue;
        }
        if (a === "--") {
          if (found === null && words[j + 1]) out.push(words[j + 1]!);
          break;
        }
        if (a.startsWith("-")) {
          if (VALUE_FLAGS.has(a)) j++;
          continue;
        }
        if (found === null) out.push(a);
        break;
      }
      // Resume after this command's words, so `git grep` isn't read twice and a pattern isn't taken for a command.
      i = j;
    }
  };
  pipeSegments(command).forEach((segment, n) => scan(shellWords(segment), n > 0));
  return out.filter((p) => p.trim());
}

/** A command cut at each unquoted `|` (not `||`). */
function pipeSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"') {
        cur += c + (command[++i] ?? "");
        continue;
      }
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "\\") {
      // Kept as written: shellWords reads the escape.
      cur += c + (command[++i] ?? "");
      continue;
    } else if (c === "|" && command[i + 1] !== "|" && command[i - 1] !== "|") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out;
}

/**
 * sgx's matches for a search the agent is about to run, when the pattern reads as guessed words
 * (two or more of them, `seen|delivered|already shown`): a single exact name is grep's best case and
 * gets nothing. Keywords only: a search runs often, and the prompt's context already had the model's say.
 */
export async function searchContext(graph: Graph, pattern: string, notes: ReturnType<typeof readNotes>, unseen: (key: string) => boolean = () => true): Promise<{ text: string; key: string } | null> {
  const terms = queryTerms(pattern);
  const subjects = terms.filter(t => !/^(?:export|import|const|let|var|return|async|function|type|interface|public|private|default)$/.test(t));
  if (subjects.length < 2) return null;
  // `\bopenGraph\b` or `touchBrief|TouchBrief`: the agent already names real code, and grep finds that.
  const named = graph.stmt<{ n: number }, [string]>("SELECT 1 AS n FROM symbols WHERE name = ? LIMIT 1");
  if (identifiers(pattern.replace(/\\[a-zA-Z]/g, " ")).some((id) => named.get(id))) return null;
  const r = await find(graph, pattern, { limit: 3, lines: 2, notes });
  // Symbols the prompt's context already showed this session aren't sent twice.
  r.hits = r.hits.filter(h => unseen(`sym:${h.key}`) && (coverage(graph, h.key, subjects) >= 2
    || (h.match?.terms.filter(t => subjects.includes(t)).length ?? 0) >= 2));
  if (!r.hits.length) return null;
  const shown = pattern.length > 60 ? `${pattern.slice(0, 59)}…` : pattern;
  return { key: `find:${[...terms].sort().join(" ")}`, text: `sgx index, best matches for "${shown}":\n${renderFind(r, { compact: true })}` };
}

/** What session start tells the agent about sgx, naming only the tools offered. */
export function sessionGuidance(tools: string[]): string {
  return [
    tools.length && "Reach for sgx before grep, find or cat when you look through this repo.",
    tools.includes("explore") && "Start unfamiliar features with sgx explore before broad searches.",
    tools.includes("ask") && "When the request uses a name, feature or decision you can't place in the code (\"v2\", \"the new flow\"), run sgx ask first: it searches notes, commits and past agent sessions.",
    tools.includes("find") && "sgx find looks up code by what it does.",
    tools.includes("read") && "Batch paths, path#symbol or path:start-end in sgx read for exact source and dependencies. Use shell reads for gaps.",
  ].filter(Boolean).join(" ");
}

/** `v2`, `new flow|redesign`: words a person would say, not code (`export const x`, `foo(`, `a.b`). */
function plainWords(pattern: string): boolean {
  return /^[\w\s|-]+$/.test(pattern) && !/\b(?:export|import|const|let|var|function|class|def|fn|return|type|interface)\b/.test(pattern);
}

/** Whether a grep pattern names code the index has: any word of it is a symbol's name. */
function namesCode(graph: Graph, pattern: string): boolean {
  // Exact names only, so the lookup stays on the name index; a hook answers in milliseconds.
  const named = graph.stmt<{ n: number }, [string]>("SELECT 1 AS n FROM symbols WHERE name = ? LIMIT 1");
  return pattern.replace(/\\[a-zA-Z]/g, " ").split(/[^A-Za-z0-9_$]+/).some((w) => w.length >= 3 && !!named.get(w));
}

/** Once per session, for a search the index has nothing for: the words may name work rather than code. */
export function askHint(pattern: string): string {
  const shown = pattern.length > 40 ? `${pattern.slice(0, 39)}…` : pattern;
  return `sgx: no symbol in the index is named like "${shown}". If it names a feature, decision or earlier work, sgx ask "${shown}" searches notes, commits and past agent sessions; sgx explore maps a feature by its words.`;
}

/** Whether prompts get the index's context: on unless `SGX_PROMPT_CONTEXT=0` or sgx.json says `"promptContext": false`. */
export function promptContextOn(root: string, env: Record<string, string | undefined> = process.env): boolean {
  if (env.SGX_PROMPT_CONTEXT === "0" || env.SGX_PROMPT_CONTEXT === "off") return false;
  try {
    return JSON.parse(readFileSync(join(root, "sgx.json"), "utf8"))?.promptContext !== false;
  } catch {
    return true;
  }
}

/** A repository-relative path, resolving symlinks when the plain form falls outside (macOS reports /private/var for /var). */
function repoPath(root: string, raw: string): string {
  if (!isAbsolute(raw)) return raw;
  const plain = relative(root, raw);
  if (!plain.startsWith("..")) return plain;
  try {
    return relative(realpathSync(root), realpathSync(raw));
  } catch {
    return plain;
  }
}

/** A pre-tool event is evidence of a request only. Never veto it or assume the prior call succeeded. */
function repeatedRead(graph: Graph, input: HookInput, paths: string[], ledger: ShownLedger, now: number): string {
  const session = input.session_id;
  if (input.source === "opencode-notes" || !session || !paths.length || ledger.has(session, "sgx:repeat-read") || !offeredTools(graph.root).includes("read")) return "";
  const args = input.tool_input;
  if (input.tool_name === "Read") {
    if (args?.offset != null || args?.limit != null || args?.pages != null) return "";
  } else if (input.tool_name === "Bash") {
    const command = String(args?.command ?? "").trim();
    if (!/^(?:\/bin\/)?cat\s/.test(command) || /[|;&<>$`\n]/.test(command) || shellWords(command).slice(1).some(w => w.startsWith("-") && w !== "--")) return "";
  } else return "";
  const keys: string[] = [];
  let repeated = false;
  for (const raw of paths) {
    try {
      const path = localPath(graph.root, raw);
      if (!path || !graph.stmt("SELECT 1 FROM files WHERE path=? AND source_id IS NULL").get(path)) continue;
      const full = join(graph.root, path);
      const stat = statSync(full);
      if (!stat.isFile() || stat.size > 2_000_000) continue;
      const key = "read:" + Bun.hash(path).toString(36) + ":" + Bun.hash(readFileSync(full)).toString(36);
      repeated ||= ledger.has(session, key);
      keys.push(key);
    } catch {
      // A disappearing file must not prevent notes for the rest of the batch.
    }
  }
  if (repeated) keys.push("sgx:repeat-read");
  try {
    ledger.add(session, keys, now);
  } catch {
    return "";
  }
  return repeated ? "sgx: unchanged source requested again. Reuse it if already visible, or batch just the missing path#symbol or path:start-end targets with sgx read." : "";
}

function hookNotes(graph: Graph) {
  const notes = readNotes(graph.root, graph);
  if (process.env.SGX_LEARN !== "0") {
    try {
      notes.push(...localDrafts(graph.root));
    } catch {
      // Unreadable local drafts should never hide shared notes.
    }
  }
  return notes;
}

/** The answer for one hook event, or null when there is nothing worth the agent's context. */
export async function handleHook(graph: Graph, input: HookInput, opts: { now?: number; home?: string } = {}): Promise<HookOutput | null> {
  const now = opts.now ?? Date.now();
  const home = opts.home ? { home: opts.home } : {};
  const root = graph.root;
  const event = input.hook_event_name ?? "";
  const session = input.session_id ?? "";
  const ledger = new ShownLedger(root);
  const unseen = (slug: string): boolean => !ledger.has(session, slug);
  let text = "";
  if (event === "SessionStart") {
    const sessions = readSessions(root, { now, ...home });
    let drafts = "";
    if (graph.epoch() && process.env.SGX_LEARN !== "0") {
      try {
        const report = learn(graph, sessions.filter(s => s.id !== session));
        if (report.added) drafts = `sgx learned ${report.added} local draft${report.added === 1 ? "" : "s"}. Review with sgx learn.`;
      } catch {
        // A read-only checkout must still get the session brief.
      }
    }
    const tools = offeredTools(root);
    const guidance = sessionGuidance(tools);
    text = [guidance, startBrief(readNotes(root), sessions, session, now), drafts, relayStart(root, now)].filter(Boolean).join("\n");
  } else if (event === "UserPromptSubmit" && input.prompt) {
    const notes = hookNotes(graph);
    const r = promptBrief(graph, notes, readSessions(root, { now, ...home }), input.prompt, session, unseen);
    ledger.add(session, r.slugs, now);
    let text2 = "";
    if (promptContextOn(root)) {
      // Loaded only when the prompt has something to search for: `continue` doesn't pay for the model.
      const embedder = () => (vectorsEnabled(root) && hasVectors(graph) ? loadEmbedder() : Promise.resolve(null));
      const pack = () => promptContext(graph, input.prompt!, { notes, embedder, shown: (k) => !unseen(`sym:${k}`) }).catch(() => null);
      let p = await pack();
      // A file edited since the last index pass is re-read and the pack made again, so its line numbers are the file's own.
      const stale = p ? staleFiles(graph, p.paths) : [];
      if (stale.length && (await indexRepo(graph, { files: stale, skipGit: true, lockWaitMs: 0 }).then(() => true, () => false))) p = await pack();
      if (process.env.SGX_FEEDBACK !== "0" && graph.epoch()) {
        recordLookup(root, session, input.prompt, p?.paths ?? [], p?.text.length ?? 0, now);
      }
      if (p?.text) {
        ledger.add(session, p.keys.map((k) => `sym:${k}`), now);
        text2 = p.text;
      }
    }
    // Once per session: an older sgx still running here hangs the way 0.2.0 did until restarted.
    const older = unseen("sgx:older-writer") ? olderSgxNotice(graph, now) : "";
    if (older) ledger.add(session, ["sgx:older-writer"], now);
    text = [r.text, text2, older].filter(Boolean).join("\n\n");
  } else if (event === "PreToolUse" && TOUCH_TOOLS.has(input.tool_name ?? "")) {
    const command = String(input.tool_input?.command ?? "");
    const patterns = input.tool_name === "Grep" ? [String(input.tool_input?.pattern ?? "")].filter(Boolean) : input.tool_name === "Bash" ? grepPatterns(command) : [];
    const paths = input.tool_name === "Bash" ? shellPaths(command, input.cwd ?? root, root) : input.tool_name === "Grep" ? [] : touchedPaths(input.tool_input);
    // Most shell commands name no file and search nothing: answer before reading any notes.
    if (paths.length === 0 && patterns.length === 0) return null;
    if (process.env.SGX_FEEDBACK !== "0" && /^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/.test(input.tool_name ?? "")) {
      recordEdit(root, session, paths, now);
    }
    const notes = hookNotes(graph);
    const parts: string[] = [];
    const reminder = repeatedRead(graph, input, paths, ledger, now);
    if (reminder) parts.push(reminder);
    const searched = Object.keys(ledger.entries(session)).filter((k) => k.startsWith("find:")).length;
    for (const pattern of searched < SEARCHES_MAX ? patterns.slice(0, 1) : []) {
      const found = await searchContext(graph, pattern, notes, unseen).catch(() => null);
      if (found && unseen(found.key)) {
        ledger.add(session, [found.key], now);
        parts.push(found.text);
      } else if (!found && unseen("sgx:ask-hint") && plainWords(pattern) && offeredTools(root).includes("ask") && !namesCode(graph, pattern)) {
        ledger.add(session, ["sgx:ask-hint"], now);
        parts.push(askHint(pattern));
      }
    }
    for (const raw of paths) {
      const path = repoPath(root, raw);
      if (!path || path.startsWith("..")) continue;
      // Re-index just this file first, so "code changed since written" is about the file as it is now.
      // A hook answers in milliseconds, so while another process holds the index it reads the index as is.
      if (notes.some((n) => n.anchors.some((a) => a.path === path && a.qualname))) await indexRepo(graph, { files: [path], skipGit: true, lockWaitMs: 0 }).catch(() => {});
      const r = touchBrief(graph, notes, path, unseen);
      ledger.add(session, r.slugs, now);
      if (r.text) parts.push(r.text);
      // Teammates' agents come from the relay cache the UI or MCP server keeps; the hook never calls out.
      const team = unseen(`relay:${path}`) ? relayTouch(root, path, now) : "";
      if (team) {
        ledger.add(session, [`relay:${path}`], now);
        parts.push(team);
      }
    }
    text = parts.join("\n");
  }
  if (!text) return null;
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}

/** Claude Code settings that wire these hooks; `sgx hooks` prints them for a person to merge. */
export function claudeHooks(command: string): Record<string, unknown> {
  const hook = [{ type: "command", command: `${command} hook` }];
  return {
    hooks: {
      SessionStart: [{ hooks: hook }],
      UserPromptSubmit: [{ hooks: hook }],
      PreToolUse: [{ matcher: TOUCH_MATCHER, hooks: hook }],
    },
  };
}
