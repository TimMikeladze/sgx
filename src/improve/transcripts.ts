/**
 * Reading what the agent actually did (docs/improve.md). Claude Code and Codex both write one JSONL
 * file per session; every tool call and every tool result is in there, which is the only place the
 * calls sgx did *not* serve can be seen.
 *
 * Nothing here writes: transcripts belong to the agent. Reads are bounded by file count and size, and
 * a line that does not parse is skipped rather than failing the command.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Newest sessions read per agent. */
export const MAX_FILES = 24;
/** A single transcript larger than this is skipped: a runaway log is not worth the memory. */
export const MAX_BYTES = 32 * 1024 * 1024;

export type Agent = "claude" | "codex";

/** One tool call an agent made, with what it got back. */
export interface AgentCall {
  agent: Agent;
  session: string;
  ts: number;
  /** `Bash`, `Read`, `Grep`, `mcp__sgx__where`, `shell`… as the agent's own transcript names it. */
  tool: string;
  /** The interesting input: a command line, a path, a pattern. */
  input: string;
  /** Characters of the result the agent received; its token cost is this over four. */
  resultChars: number;
}

export interface TranscriptScan {
  calls: AgentCall[];
  sessions: number;
  files: string[];
  /** Agents whose transcript directory exists at all — nothing found is not the same as not installed. */
  agents: Agent[];
}

/** Claude Code names a project directory after the absolute path, with everything else hyphenated. */
export function claudeSlug(root: string): string {
  return root.replaceAll(/[^A-Za-z0-9]/g, "-");
}

const newestFirst = (dir: string, files: string[]): string[] =>
  files
    .map((f) => ({ f: join(dir, f), t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t)
    .slice(0, MAX_FILES)
    .map((x) => x.f);

/** Session files for one repository, newest first; empty when the agent is not installed. */
export function transcriptFiles(root: string, home = homedir()): { claude: string[]; codex: string[] } {
  const claudeDir = join(home, ".claude", "projects", claudeSlug(root));
  const claude = existsSync(claudeDir) ? newestFirst(claudeDir, readdirSync(claudeDir).filter((f) => f.endsWith(".jsonl"))) : [];
  const codexDir = join(home, ".codex", "sessions");
  const codex: string[] = [];
  if (existsSync(codexDir)) {
    // Codex nests sessions by date; the tree is shallow and small, so one bounded walk is enough.
    const walk = (dir: string, depth: number): void => {
      if (depth > 4) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path, depth + 1);
        else if (entry.name.endsWith(".jsonl")) codex.push(path);
      }
    };
    try {
      walk(codexDir, 0);
    } catch {
      // A sessions directory that cannot be walked is simply no evidence.
    }
  }
  const codexNewest = codex
    .map((f) => ({ f, t: statSync(f).mtimeMs }))
    .sort((a, b) => b.t - a.t)
    .slice(0, MAX_FILES)
    .map((x) => x.f);
  return { claude, codex: codexNewest };
}

const textOf = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("\n");
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    if (o.content !== undefined) return textOf(o.content);
  }
  return "";
};

/** The field worth reporting for a tool call: the command, the path, the pattern. */
function inputOf(tool: string, input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  for (const key of ["command", "file_path", "path", "pattern", "query", "question", "task", "notebook_path"]) {
    const v = input[key];
    if (typeof v === "string" && v) return v;
  }
  try {
    return JSON.stringify(input);
  } catch {
    return "";
  }
}

/** Parse one transcript file of either agent. Returns the session id, or null when it held nothing. */
export async function readTranscript(file: string, agent: Agent, out: AgentCall[]): Promise<string | null> {
  let raw: string;
  try {
    if (statSync(file).size > MAX_BYTES) return null;
    raw = await Bun.file(file).text();
  } catch {
    return null;
  }
  let session = "";
  const pending = new Map<string, AgentCall>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof msg.sessionId === "string" && msg.sessionId) session = msg.sessionId;
    if (typeof msg.id === "string" && !session) session = msg.id;
    const ts = Date.parse(msg.timestamp ?? "") || 0;

    // Claude Code: content blocks on the message. Codex: the same shape under `payload`.
    const body = msg.message ?? msg.payload ?? msg;
    const content = body?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_use" && typeof block.name === "string") {
        const call: AgentCall = {
          agent,
          session: session || file,
          ts,
          tool: block.name,
          input: inputOf(block.name, block.input),
          resultChars: 0,
        };
        out.push(call);
        if (typeof block.id === "string") pending.set(block.id, call);
      } else if (block.type === "tool_result") {
        const call = typeof block.tool_use_id === "string" ? pending.get(block.tool_use_id) : undefined;
        if (call) {
          call.resultChars = textOf(block.content).length;
          pending.delete(block.tool_use_id);
        }
      }
    }
  }
  return session || null;
}

/** Every tool call both agents made in this repository, newest sessions first. */
export async function scanTranscripts(root: string, opts: { home?: string; since?: number } = {}): Promise<TranscriptScan> {
  const home = opts.home ?? homedir();
  const files = transcriptFiles(root, home);
  const calls: AgentCall[] = [];
  const sessions = new Set<string>();
  const used: string[] = [];
  const agents: Agent[] = [];
  if (existsSync(join(home, ".claude", "projects", claudeSlug(root)))) agents.push("claude");
  if (existsSync(join(home, ".codex", "sessions"))) agents.push("codex");

  for (const [agent, list] of [["claude", files.claude], ["codex", files.codex]] as [Agent, string[]][]) {
    for (const file of list) {
      const before = calls.length;
      const session = await readTranscript(file, agent, calls);
      // Codex keeps every project in one tree, so a session that never touched this root is dropped.
      if (agent === "codex" && !(await mentionsRoot(file, root))) {
        calls.length = before;
        continue;
      }
      if (calls.length > before) {
        used.push(file);
        sessions.add(session ?? file);
      }
    }
  }
  const since = opts.since;
  return {
    // A transcript line without a timestamp still counts: it is evidence, just not dated.
    calls: since === undefined ? calls : calls.filter((c) => c.ts === 0 || c.ts >= since),
    sessions: sessions.size,
    files: used,
    agents,
  };
}

/** Codex sessions are global; only the ones whose recorded cwd is this repository are evidence. */
async function mentionsRoot(file: string, root: string): Promise<boolean> {
  try {
    const head = await Bun.file(file).slice(0, 8192).text();
    return head.includes(root);
  } catch {
    return false;
  }
}
