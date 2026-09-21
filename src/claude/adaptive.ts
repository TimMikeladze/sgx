/**
 * Auto mode (docs/transparent.md, "Auto"): sgx decides per session how much of itself to show.
 *
 * Measured (docs/token-budget.md, phase 10): transparent mode costs what plain Claude Code does on
 * narrow tasks, and only the classic mode wins repository-wide ones: an agent that knows `sgx show`
 * stops reading whole files. So a session starts transparent — nothing in context — and escalates
 * once the work turns wide: a prompt that asks about the whole repository, or an agent that has
 * already read WIDE_FILES files or run WIDE_SEARCHES searches. Escalating is one short note, once,
 * naming sgx's shell commands (no MCP schemas to carry), and from then on a whole read of a file
 * over READ_LINES gets its outline, as in the classic guard.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { SGX_DIR } from "../db/graph.ts";
import type { GuardCall } from "./guard.ts";
import { planSearch } from "./transparent.ts";
import { segments } from "./guard.ts";

/** Distinct files read before a session counts as wide. */
export const WIDE_FILES = 5;
/** Searches run before a session counts as wide. */
export const WIDE_SEARCHES = 5;

/** A prompt that asks about the repository as a whole. */
export const WIDE_PROMPT =
  /\b(every(where)?|all (the )?(places|callers|call sites|files|modules|uses|usages|functions|references|occurrences)|across (the )?(repo|repository|codebase|modules|files)|audit|whole (repo|repository|codebase|project)|list (all|every|each)|which (files|modules|functions|places|components)|find all)\b/i;

export interface AutoState {
  files: string[];
  searches: number;
  wide: boolean;
  /** Whether the note has been given. */
  told: boolean;
  /** The last tool calls counted, so a twin hook does not count one twice. */
  ids?: string[];
}

const stateFile = (root: string, session: string): string => join(root, SGX_DIR, "hooks", `auto-${Bun.hash(session).toString(36)}.json`);

export function loadState(root: string, session: string): AutoState {
  try {
    return { files: [], searches: 0, wide: false, told: false, ...(JSON.parse(readFileSync(stateFile(root, session), "utf8")) as Partial<AutoState>) };
  } catch {
    return { files: [], searches: 0, wide: false, told: false };
  }
}

export function saveState(root: string, session: string, state: AutoState): void {
  try {
    const file = stateFile(root, session);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(state));
  } catch {}
}

/** What a call adds to the session's picture: a file it reads, or a search. */
export function observeCall(call: GuardCall): { file?: string; search?: boolean } {
  if (call.kind === "read" && call.path) return { file: call.path };
  if (call.kind === "search") return { search: true };
  if (call.kind !== "shell" || !call.command) return {};
  for (const words of segments(call.command)) {
    const verb = (words[0] ?? "").split("/").pop()!;
    if (planSearch(words) || ["grep", "rg", "ag", "ack"].includes(verb) || (verb === "git" && words[1] === "grep")) return { search: true };
    if (["cat", "head", "tail", "sed", "nl", "less"].includes(verb)) {
      const file = words.slice(1).filter((w) => !w.startsWith("-") && !/^\d+(,\d+)?p?$/.test(w)).pop();
      if (file) return { file };
    }
  }
  return {};
}

/** Record one call; true when this call is the one that makes the session wide. */
export function recordCall(state: AutoState, call: GuardCall): boolean {
  if (state.wide) return false;
  const seen = observeCall(call);
  if (seen.file && !state.files.includes(seen.file)) state.files.push(seen.file);
  if (seen.search) state.searches++;
  if (state.files.length >= WIDE_FILES || state.searches >= WIDE_SEARCHES) {
    state.wide = true;
    return true;
  }
  return false;
}

/** The one note a wide session gets: sgx's three shell commands, with how to run them here. */
export function wideNote(cli: string): string {
  return [
    `This task spans the repository, and sgx has indexed it (run it as \`${cli}\`). Three shell commands answer for a fraction of reading files:`,
    "- `sgx search <text> [paths]`: every hit, grouped under the function or section it falls in, each with a handle (`@a1b2c`).",
    "- `sgx outline <paths…>`: the signatures of whole files or directories at once, with handles and line ranges.",
    "- `sgx show @handle …`: exactly that function or section, instead of the file around it.",
  ].join("\n");
}
