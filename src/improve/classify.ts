/**
 * Which sgx tool would have answered a call the agent made another way (docs/improve.md).
 *
 * The mapping is deliberately small. A wrong accusation costs more than a missed one: it teaches an
 * agent to distrust the report, and it puts a false line in the generated guidance. Anything
 * ambiguous — a grep outside the repository, a read of a file nothing indexed, a pipeline whose
 * first command is not a search — is left alone.
 */
import { segments as shellSegments } from "../claude/guard.ts";
import type { AgentCall } from "./transcripts.ts";

/** The habit, and the tool that replaces it. */
export interface Displacement {
  /** `grep`, `read`, `list`, `glob`: the shape of the workaround, not the command's name. */
  kind: "grep" | "read" | "list" | "glob";
  /** The sgx tools that cover it, best first. */
  covers: string[];
  call: AgentCall;
}

const SEARCH = /^(?:rg|grep|egrep|fgrep|ag|ack)\b/;
const GIT_GREP = /^git\s+grep\b/;
const CONFIG = /\.(?:json|jsonc|ya?ml|toml)$/i;
const READ = /^(?:cat|head|tail|less|more|bat)\b/;
const SED_READ = /^sed\s+-n\b/;
const FIND = /^find\b/;
const LS = /^ls\b/;

/** Build artefacts and vendored trees: nothing indexes them, so reading them is not displaced. */
/** A ranged `Read` that returned no more than this (~250 lines) is what the guard allows on purpose. */
const RANGED_OK_CHARS = 20_000;
const IGNORED =/(?:^|\/)(?:node_modules|dist|build|coverage|\.git|\.sgx|target|vendor|__pycache__)(?:\/|$)/;
/** Paths outside the repository — a temp file, a home-directory config — are the agent's own business. */
const isOutside = (path: string, root: string): boolean => (path.startsWith("/") && !path.startsWith(`${root}/`)) || path.startsWith("../") || path.startsWith("~");

/** sgx's own MCP tools, however the client namespaced them (`mcp__sgx__where`). */
export function sgxToolOf(tool: string): string | null {
  const m = /^mcp__sgx__(\w+)$/.exec(tool);
  if (m) return m[1]!;
  return null;
}

/**
 * One shell command line can hold several; only the first word of each segment decides, because a
 * `| grep` filtering another command's output is not a search of the repository.
 */
function segments(command: string): string[] {
  // The guard's splitter: quote- and heredoc-aware, so `echo 'a; grep x src'` is one echo.
  return shellSegments(command)
    .filter((words) => !words.piped && !words.some((w) => w === ">" || w === ">>" || /^>{1,2}[^&]/.test(w)))
    .map((words) => words.slice(Math.max(0, words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w)))).join(" "))
    .filter(Boolean);
}

/**
 * The file or directory a command names: the first argument that is not a flag and not a glob.
 * `ls src` names a directory as surely as `cat src/index.ts` names a file.
 */
function targetOf(segment: string): string | null {
  const parts = segment.split(/\s+/).slice(1).filter((p) => !p.startsWith("-") && !p.includes("*"));
  return parts.find((p) => /^[\w./~-]+$/.test(p)) ?? null;
}

/**
 * What an agent call displaces, or null. `indexed` answers whether a path is a file sgx holds — a
 * read of an unindexed file is not something `show` could have served.
 */
export function classify(call: AgentCall, root: string, indexed: (path: string) => boolean): Displacement | null {
  const kindOf = (kind: Displacement["kind"], covers: string[]): Displacement => ({ kind, covers, call });

  // A call the guard refused cost the agent only its advice: not displaced, and counted apart.
  if (call.denied) return null;
  // A short ranged read is what the guard asks for, so it is not one to route elsewhere.
  if (call.tool === "Read" && call.ranged && call.resultChars <= RANGED_OK_CHARS) return null;

  // The agent's own structured tools say what they are without parsing.
  if (call.tool === "Grep") return kindOf("grep", ["search", "find"]);
  if (call.tool === "Glob") return kindOf("glob", ["find", "outline"]);
  if (call.tool === "Read" || call.tool === "NotebookRead") {
    const path = call.input;
    if (!path || isOutside(path, root) || IGNORED.test(path) || CONFIG.test(path)) return null;
    return indexed(path) ? kindOf("read", ["show", "outline"]) : null;
  }
  if (call.tool !== "Bash" && call.tool !== "shell" && call.tool !== "local_shell") return null;

  // After a `cd` out of the repository, nothing that follows is about it.
  let away = false;
  for (const segment of segments(call.input)) {
    const cd = /^cd\s+(\S+)/.exec(segment);
    if (cd) {
      away = isOutside(cd[1]!, root);
      continue;
    }
    if (away) continue;
    if (SEARCH.test(segment) || GIT_GREP.test(segment)) {
      // Any path in it outside the repository or in a build tree, globbed or not, makes it not ours.
      if (segment.split(/\s+/).slice(1).some((w) => w !== "/dev/null" && (isOutside(w, root) || IGNORED.test(w)))) continue;
      return kindOf("grep", ["search", "find"]);
    }
    if (FIND.test(segment)) {
      const target = targetOf(segment);
      if (target && isOutside(target, root)) continue;
      return kindOf("glob", ["find", "outline"]);
    }
    if (READ.test(segment) || SED_READ.test(segment)) {
      const target = targetOf(segment);
      if (!target || isOutside(target, root) || IGNORED.test(target) || !indexed(target)) continue;
      // A plain read of config is the shell's by design (docs/guard.md): short, and needed verbatim.
      if (CONFIG.test(target)) continue;
      return kindOf("read", ["show", "outline"]);
    }
    if (LS.test(segment)) {
      const target = targetOf(segment);
      if (!target || isOutside(target, root) || IGNORED.test(target) || CONFIG.test(target) || !indexed(target)) continue;
      return kindOf("list", ["outline"]);
    }
  }
  return null;
}

/** What to call the habit in a sentence an agent will read. */
export const HABIT: Record<Displacement["kind"], string> = {
  grep: "searched with grep",
  read: "read a whole file",
  list: "listed a directory",
  glob: "walked the tree with find",
};

/** The same habit named as a thing to stop doing, for the generated guidance. */
export const STOP: Record<Displacement["kind"], string> = {
  grep: "Do not grep this repository",
  read: "Do not read a source file whole to find something in it",
  list: "Do not list source directories",
  glob: "Do not walk the tree with `find`",
};

/** Plural noun for a count of the habit. */
export const NOUN: Record<Displacement["kind"], string> = {
  grep: "searches",
  read: "whole-file reads",
  list: "directory listings",
  glob: "tree walks",
};
