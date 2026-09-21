/**
 * Reading what the agent actually did (docs/improve.md). Claude Code and Codex both write one JSONL
 * file per session; opencode keeps its sessions in one SQLite store (`~/.local/share/opencode`), and
 * fx one event log per session (`~/.fx/sessions/<id>/events.jsonl`). Every tool call and every tool
 * result is in there, which is the only place the calls sgx did *not* serve can be seen. Tool names
 * are mapped to Claude Code's (`run_command` and `bash` are `Bash`), so one classifier reads them all.
 *
 * Nothing here writes: transcripts belong to the agent. Reads are bounded by file count and size, and
 * a line that does not parse is skipped rather than failing the command.
 */
import { launchFailure } from "../claude/launch.ts";
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Newest sessions read per agent. */
export const MAX_FILES = 24;
/** A single transcript larger than this is skipped: a runaway log is not worth the memory. */
export const MAX_BYTES = 32 * 1024 * 1024;

export type Agent = "claude" | "codex" | "opencode" | "fx";

/** opencode's and fx's tool names, as Claude Code's: the budget and the classifier know those. */
const CANONICAL: Record<string, string> = {
  bash: "Bash",
  run_command: "Bash",
  shell: "Bash",
  read: "Read",
  read_file: "Read",
  edit: "Edit",
  edit_file: "Edit",
  write: "Write",
  write_file: "Write",
  grep: "Grep",
  grep_files: "Grep",
  glob: "Glob",
  glob_files: "Glob",
  list: "Glob",
};

/** A tool name as Claude Code would write it; opencode names an MCP tool `<server>_<tool>`. */
export function canonicalTool(tool: string): string {
  if (CANONICAL[tool]) return CANONICAL[tool]!;
  const sgx = /^sgx_(\w+)$/.exec(tool);
  return sgx ? `mcp__sgx__${sgx[1]}` : tool;
}

/** One call from a structured store, shaped like a transcript's. */
function callOf(agent: Agent, session: string, ts: number, tool: string, input: Record<string, unknown> | undefined, result: string): AgentCall {
  const name = canonicalTool(tool);
  const call: AgentCall = { agent, session, ts, tool: name, input: inputOf(name, input), resultChars: result.length, inputChars: input ? JSON.stringify(input).length : 0 };
  if (input && (input.offset !== undefined || input.limit !== undefined)) call.ranged = true;
  const failed = launchFailure(call.input, result);
  if (failed) call.launchFailed = failed;
  return call;
}

/** Symlinks resolved (macOS temp dirs live behind one); a path that is gone is taken as written. */
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Whether an agent's recorded directory is `root` or inside it, symlinks resolved on both sides. */
export const under = (dir: unknown, root: string): boolean => {
  if (typeof dir !== "string") return false;
  if (dir === root || dir.startsWith(`${root}/`)) return true;
  const [d, r] = [real(dir), real(root)];
  return d === r || d.startsWith(`${r}/`);
};

/** opencode's store: `$XDG_DATA_HOME/opencode/opencode.db`, else `~/.local/share/opencode/opencode.db`. */
export function opencodeStore(home = homedir(), env: Record<string, string | undefined> = process.env): string {
  return join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), "opencode", "opencode.db");
}

/** Every opencode tool call made in `root`, from its newest sessions. Returns the session ids read. */
export function readOpencode(store: string, root: string, out: AgentCall[]): string[] {
  if (!existsSync(store)) return [];
  let db: Database;
  try {
    db = new Database(store, { readonly: true });
  } catch {
    return [];
  }
  try {
    const sessions = db
      .query<{ id: string; directory: string }, []>("SELECT id, directory FROM session ORDER BY time_updated DESC")
      .all()
      .filter((s) => under(s.directory, root))
      .slice(0, MAX_FILES);
    const parts = db.query<{ data: string; time_created: number }, [string]>("SELECT data, time_created FROM part WHERE session_id = ? ORDER BY time_created, id");
    const read: string[] = [];
    for (const s of sessions) {
      const before = out.length;
      for (const p of parts.all(s.id)) {
        let d: { type?: string; tool?: string; state?: { input?: Record<string, unknown>; output?: unknown; error?: unknown } };
        try {
          d = JSON.parse(p.data);
        } catch {
          continue;
        }
        if (d.type !== "tool" || typeof d.tool !== "string") continue;
        out.push(callOf("opencode", s.id, p.time_created, d.tool, d.state?.input, textOf(d.state?.output ?? d.state?.error ?? "")));
      }
      if (out.length > before) read.push(s.id);
    }
    return read;
  } catch {
    // A store from another opencode version is simply no evidence.
    return [];
  } finally {
    db.close();
  }
}

/** fx 0.0.10+: `session.json` names the workspace; events pair `tool_call` with `tool_result` by id. */
async function readFxV2(raw: string, meta: string, root: string, out: AgentCall[]): Promise<string | null> {
  let session: { id?: string; workspace_root?: string };
  try {
    session = JSON.parse(await Bun.file(meta).text());
  } catch {
    return null;
  }
  if (!under(session.workspace_root, root)) return null;
  const id = String(session.id ?? meta);
  const pending = new Map<string, AgentCall>();
  const before = out.length;
  for (const line of raw.split("\n")) {
    let e: { timestamp_ms?: number; event?: Record<string, any> };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const call = e.event?.tool_call;
    if (call && typeof call.tool_name === "string") {
      let input: Record<string, unknown> | undefined;
      try {
        input = JSON.parse(call.arguments_json ?? "{}");
      } catch {}
      const c = callOf("fx", id, e.timestamp_ms ?? 0, call.tool_name, input, "");
      out.push(c);
      if (typeof call.call_id === "string") pending.set(call.call_id, c);
    }
    const result = e.event?.tool_result;
    if (result && typeof result.call_id === "string") {
      const c = pending.get(result.call_id);
      // What the agent received: the stored result, whose size fx records.
      if (c) c.resultChars = typeof result.output_bytes === "number" ? result.output_bytes : String(result.preview ?? "").length;
    }
  }
  return out.length > before ? id : null;
}

/** fx's session logs under `home`, newest first. */
export function fxSessionFiles(home = homedir()): string[] {
  const dir = join(home, ".fx", "sessions");
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, "events.jsonl")))
      .map((e) => ({ f: join(dir, e.name, "events.jsonl"), t: statSync(join(dir, e.name, "events.jsonl")).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .map((x) => x.f);
  } catch {
    return [];
  }
}

/**
 * One fx session log, when its workspace is `root`. Two formats: fx 0.0.10+ keeps the workspace in
 * `session.json` beside a v2 `events.jsonl` of `tool_call` / `tool_result` events (its shell tool is
 * `shell`, arguments `{action: "run", command}`); earlier versions named the workspace in a
 * `session_started` event and carried each turn's tool steps in `history_turn_committed`. Returns
 * the session id, or null when it held nothing here.
 */
export async function readFx(file: string, root: string, out: AgentCall[]): Promise<string | null> {
  let raw: string;
  try {
    if (statSync(file).size > MAX_BYTES) return null;
    raw = await Bun.file(file).text();
  } catch {
    return null;
  }
  const meta = join(dirname(file), "session.json");
  if (existsSync(meta)) return readFxV2(raw, meta, root, out);
  let session = "";
  let here = false;
  const before = out.length;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let e: { kind?: string; timestamp_ms?: number; payload?: Record<string, any> };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.kind === "session_started") {
      session = String(e.payload?.id ?? "");
      here = under(e.payload?.workspace_root, root);
      if (!here) return null;
    }
    if (e.kind !== "history_turn_committed" || !here) continue;
    for (const step of e.payload?.turn?.execution?.tool_steps ?? []) {
      const results = new Map<string, string>();
      for (const r of step.tool_results ?? []) results.set(r.tool_call_id, typeof r.output === "string" ? r.output : textOf(r.output));
      for (const c of step.tool_calls ?? []) {
        let input: Record<string, unknown> | undefined;
        try {
          input = JSON.parse(c.arguments_json ?? "{}");
        } catch {}
        out.push(callOf("fx", session || file, e.timestamp_ms ?? 0, String(c.name ?? ""), input, results.get(c.id) ?? ""));
      }
    }
  }
  return out.length > before ? session || file : null;
}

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
  /** Characters of the call's whole input: for an edit, what the agent had to write. */
  inputChars?: number;
  /** For a file read: whether it asked for a line range (`offset`/`limit`), which the guard allows. */
  ranged?: boolean;
  /** The guard refused the call and the agent got advice instead: an attempt, not a leak. */
  denied?: boolean;
  /** A shell line meant to run sgx that never launched it: the shell's error (src/claude/launch.ts). */
  launchFailed?: string;
}

/** What a guard denial says in the result the agent gets back (src/claude/guard.ts, `advice`). */
export const DENIED_MARK = "sgx indexes this code";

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
  for (const key of ["command", "file_path", "filePath", "path", "pattern", "query", "question", "task", "notebook_path"]) {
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
          inputChars: block.input && typeof block.input === "object" ? JSON.stringify(block.input).length : 0,
        };
        if (block.input && (block.input.offset !== undefined || block.input.limit !== undefined)) call.ranged = true;
        out.push(call);
        if (typeof block.id === "string") pending.set(block.id, call);
      } else if (block.type === "tool_result") {
        const call = typeof block.tool_use_id === "string" ? pending.get(block.tool_use_id) : undefined;
        if (call) {
          const text = textOf(block.content);
          call.resultChars = text.length;
          if (block.is_error && text.includes(DENIED_MARK)) call.denied = true;
          const failed = launchFailure(call.input, text);
          if (failed) call.launchFailed = failed;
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
  const store = opencodeStore(home, opts.home === undefined ? process.env : {});
  if (existsSync(store)) agents.push("opencode");
  if (existsSync(join(home, ".fx", "sessions"))) agents.push("fx");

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
  // opencode and fx keep their own stores; with a `home` override (tests), only under that home.
  const opencodeSessions = readOpencode(store, root, calls);
  for (const id of opencodeSessions) sessions.add(id);
  if (opencodeSessions.length) used.push(store);
  for (const file of fxSessionFiles(home).slice(0, MAX_FILES * 4)) {
    const session = await readFx(file, root, calls);
    if (session) {
      used.push(file);
      sessions.add(session);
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
export async function mentionsRoot(file: string, root: string): Promise<boolean> {
  try {
    const head = await Bun.file(file).slice(0, 8192).text();
    return head.includes(root);
  } catch {
    return false;
  }
}
