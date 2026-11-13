/**
 * Agent-host hooks for v2 (docs/v2/design.md, "Agent contract"). One entry point reads the hook's
 * JSON from stdin and answers with `additionalContext` or nothing. It never denies, rewrites or
 * delays a tool call, and a repository with no notes and no other agents adds zero tokens.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import type { Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { relayStart, relayTouch } from "./relay.ts";
import { promptBrief, ShownLedger, startBrief, touchBrief } from "./brief.ts";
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

const TOUCH_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch"]);
const PATCH_FILE = /\*\*\* (?:Add|Update|Delete) File: ([^\n]+)/g;

/** The files a tool call opens or changes: `file_path`, or every file named in a Codex patch. */
export function touchedPaths(input: Record<string, unknown> | undefined): string[] {
  const direct = String(input?.file_path ?? input?.notebook_path ?? "");
  if (direct) return [direct];
  const patch = [input?.patch, input?.input, input?.command].find((v) => typeof v === "string") as string | undefined;
  return patch ? [...patch.matchAll(PATCH_FILE)].map((m) => m[1]!.trim()) : [];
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
    const notes = readNotes(root);
    const parts: string[] = [];
    for (const raw of touchedPaths(input.tool_input)) {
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
      PreToolUse: [{ matcher: "Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch", hooks: hook }],
    },
  };
}
