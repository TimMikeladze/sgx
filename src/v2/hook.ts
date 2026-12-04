/**
 * Agent-host hooks for v2 (docs/v2/design.md, "Agent contract"). One entry point reads the hook's
 * JSON from stdin and answers with `additionalContext` or nothing. It never denies, rewrites or
 * delays a tool call, and a repository with no notes and no other agents adds zero tokens.
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { relayStart, relayTouch } from "./relay.ts";
import { promptBrief, ShownLedger, startBrief, touchBrief } from "./brief.ts";
import { TOUCH_MATCHER } from "./init.ts";
import { readNotes } from "./notes.ts";
import { readSessions } from "./sessions.ts";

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
  hookSpecificOutput: { hookEventName: string; additionalContext: string };
}

const TOUCH_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch", "Bash"]);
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
    text = [startBrief(readNotes(root), readSessions(root, { now, ...home }), session, now), relayStart(root, now)].filter(Boolean).join("\n");
  } else if (event === "UserPromptSubmit" && input.prompt) {
    const r = promptBrief(graph, readNotes(root), readSessions(root, { now, ...home }), input.prompt, session, unseen);
    ledger.add(session, r.slugs, now);
    text = r.text;
  } else if (event === "PreToolUse" && TOUCH_TOOLS.has(input.tool_name ?? "")) {
    const paths = input.tool_name === "Bash"
      ? shellPaths(String(input.tool_input?.command ?? ""), input.cwd ?? root, root)
      : touchedPaths(input.tool_input);
    // Most shell commands name no file: answer before reading any notes.
    if (paths.length === 0) return null;
    const notes = readNotes(root);
    const parts: string[] = [];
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
