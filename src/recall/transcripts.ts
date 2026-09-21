/**
 * Conversation turns from the agents' own transcripts (docs/recall.md). The files are located by
 * `src/improve/transcripts.ts` — one locator per agent, shared with `sgx improve` — and read here
 * for the prose instead of the tool calls: what the agent said, what it was asked, and which
 * files and handles its tool calls touched along the way.
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { type Agent, MAX_BYTES, canonicalTool, under } from "../improve/transcripts.ts";

export interface Turn {
  agent: Agent;
  session: string;
  /** Position of the turn in its session, stable across re-reads of a growing file. */
  index: number;
  ts: number;
  /** The user prompt that opened the turn. */
  prompt: string;
  /** What the agent wrote back, all its text blocks joined. */
  text: string;
  /** Repository-relative paths its tool calls read or edited. */
  paths: string[];
  /** sgx handles named in its tool calls. */
  handles: string[];
  branch?: string;
}

const MAX_TEXT = 4000;
const MAX_PROMPT = 500;
/** Paths that say nothing about the work: dependencies, sgx's own state, git internals. */
const NOISE = /(^|\/)(node_modules|\.sgx|\.git|dist|\.next)(\/|$)/;
const HANDLE = /@[0-9a-z]{5}\b/g;
const PATHISH = /(?:^|[\s"'`=(])((?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,6})(?=$|[\s"'`:),])/g;

/** Harness noise in a prompt — reminders, hook output, command wrappers — is not what was asked. */
export function cleanPrompt(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<(local-command-[a-z]+|command-[a-z]+)>[\s\S]*?<\/\1>/g, "")
    .replace(/<\/?pasted_content[^>]*>/g, "")
    .trim();
}

class TurnBuilder {
  readonly turns: Turn[] = [];
  private cur: Turn | null = null;
  private index = 0;
  constructor(
    private readonly agent: Agent,
    private readonly root: string,
    public session: string,
  ) {}

  prompt(text: string, ts: number, branch?: string): void {
    const clean = cleanPrompt(text);
    if (!clean) return;
    this.flush();
    this.cur = { agent: this.agent, session: this.session, index: this.index++, ts, prompt: clean.slice(0, MAX_PROMPT), text: "", paths: [], handles: [], ...(branch ? { branch } : {}) };
  }

  say(text: string, ts: number): void {
    if (!text.trim()) return;
    if (!this.cur) this.cur = { agent: this.agent, session: this.session, index: this.index++, ts, prompt: "", text: "", paths: [], handles: [] };
    if (this.cur.text.length < MAX_TEXT) this.cur.text = `${this.cur.text}${this.cur.text ? "\n" : ""}${text}`.slice(0, MAX_TEXT);
    if (!this.cur.ts) this.cur.ts = ts;
  }

  tool(name: string, input: unknown): void {
    if (!this.cur) return;
    const tool = canonicalTool(name);
    const add = (p: string): void => {
      const rel = isAbsolute(p) ? (under(p, this.root) ? relative(this.root, p) : "") : p.replace(/^\.\//, "");
      if (rel && !rel.startsWith("..") && !NOISE.test(rel) && !this.cur!.paths.includes(rel) && this.cur!.paths.length < 40) this.cur!.paths.push(rel);
    };
    const walk = (v: unknown, key = ""): void => {
      if (typeof v === "string") {
        for (const h of v.match(HANDLE) ?? []) if (!this.cur!.handles.includes(h) && this.cur!.handles.length < 40) this.cur!.handles.push(h);
        if (/^(file_path|filePath|path|paths|notebook_path|scope|target)$/.test(key)) add(v);
        else if (key === "command" || tool === "Bash") for (const m of v.matchAll(PATHISH)) add(m[1]!);
      } else if (Array.isArray(v)) for (const x of v) walk(x, key);
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
    };
    walk(input);
  }

  flush(): void {
    if (this.cur && this.cur.text.trim()) this.turns.push({ ...this.cur, session: this.session });
    this.cur = null;
  }
}

const textOf = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("\n");
  return "";
};

const parseArgs = (s: unknown): unknown => {
  if (typeof s !== "string") return s;
  try {
    return JSON.parse(s);
  } catch {
    return { command: s };
  }
};

/** One Claude Code or Codex JSONL session. */
export function readTurnsJsonl(file: string, agent: Agent, root: string): Turn[] {
  let raw: string;
  try {
    if (statSync(file).size > MAX_BYTES) return [];
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const b = new TurnBuilder(agent, root, file);
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof msg.sessionId === "string" && msg.sessionId) b.session = msg.sessionId;
    else if (msg.type === "session_meta" && typeof msg.payload?.id === "string") b.session = msg.payload.id;
    if (msg.isMeta || msg.isSidechain) continue;
    const ts = Date.parse(msg.timestamp ?? "") || 0;
    const body = msg.message ?? msg.payload ?? msg;
    const role: string = body?.role ?? msg.type ?? "";
    // Codex function calls sit beside the messages, not inside them.
    if (body?.type === "function_call" || body?.type === "custom_tool_call") {
      b.tool(String(body.name ?? ""), parseArgs(body.arguments ?? body.input));
      continue;
    }
    const content = body?.content;
    if (role === "user") {
      if (typeof content === "string") b.prompt(content, ts, msg.gitBranch);
      else if (Array.isArray(content)) {
        const text = content.filter((c: any) => c && (c.type === "text" || c.type === "input_text")).map((c: any) => String(c.text ?? "")).join("\n");
        if (text) b.prompt(text, ts, msg.gitBranch);
      }
    } else if (role === "assistant" && Array.isArray(content)) {
      for (const c of content) {
        if (!c || typeof c !== "object") continue;
        if ((c.type === "text" || c.type === "output_text") && typeof c.text === "string") b.say(c.text, ts);
        else if (c.type === "tool_use") b.tool(String(c.name ?? ""), c.input);
      }
    }
  }
  b.flush();
  return b.turns;
}

/** opencode sessions in `root`: text parts, with the role of the message each belongs to. */
export function readTurnsOpencode(store: string, root: string, limit: number): Turn[] {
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
      .slice(0, limit);
    const parts = db.query<{ data: string; time_created: number; msg: string | null }, [string]>(
      "SELECT p.data, p.time_created, m.data AS msg FROM part p LEFT JOIN message m ON m.id = p.message_id WHERE p.session_id = ? ORDER BY p.time_created, p.id",
    );
    const out: Turn[] = [];
    for (const s of sessions) {
      const b = new TurnBuilder("opencode", root, s.id);
      for (const p of parts.all(s.id)) {
        let d: Record<string, any>;
        let role = "";
        try {
          d = JSON.parse(p.data);
          role = p.msg ? String(JSON.parse(p.msg).role ?? "") : "";
        } catch {
          continue;
        }
        if (d.type === "text" && typeof d.text === "string") {
          if (role === "user") b.prompt(d.text, p.time_created);
          else b.say(d.text, p.time_created);
        } else if (d.type === "tool" && typeof d.tool === "string") b.tool(d.tool, d.state?.input);
      }
      b.flush();
      out.push(...b.turns);
    }
    return out;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** One fx session log (v2 events beside `session.json`), when its workspace is `root`. */
export function readTurnsFx(file: string, root: string): Turn[] {
  const meta = join(dirname(file), "session.json");
  let session: { id?: string; workspace_root?: string };
  let raw: string;
  try {
    if (statSync(file).size > MAX_BYTES) return [];
    session = JSON.parse(readFileSync(meta, "utf8"));
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  if (!under(session.workspace_root, root)) return [];
  const b = new TurnBuilder("fx", root, String(session.id ?? file));
  for (const line of raw.split("\n")) {
    let e: { timestamp_ms?: number; event?: Record<string, any> };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const ev = e.event ?? {};
    const ts = e.timestamp_ms ?? 0;
    const user = ev.User ?? ev.user ?? ev.user_message;
    const said = ev.Assistant ?? ev.assistant ?? ev.assistant_message ?? ev.agent_message;
    if (user) b.prompt(textOf(user.text ?? user.content), ts);
    if (said) b.say(textOf(said.text ?? said.content), ts);
    if (ev.tool_call && typeof ev.tool_call.tool_name === "string") b.tool(ev.tool_call.tool_name, parseArgs(ev.tool_call.arguments_json));
  }
  b.flush();
  return b.turns;
}
