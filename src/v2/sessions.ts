/**
 * Sessions (docs/v2/design.md): what each agent run did in this repository, read from the
 * transcripts the agent hosts already write. Nothing here needs the agent's cooperation, and
 * nothing leaves the machine. A session is evidence for review, never shared knowledge by itself.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

export type Agent = "claude" | "codex";
export type CommandKind = "test" | "check" | "note" | "other";

export interface Command {
  ts: number;
  cmd: string;
  ok: boolean;
  /** No corresponding result was recorded. A default ok value is not evidence of a pass. */
  unconfirmed?: boolean;
  kind: CommandKind;
  /** Paths a test command named; empty means it ran the whole suite. */
  scope: string[];
  /** Test counts from the runner's summary, when it printed one. */
  passed?: number;
  failed?: number;
  total?: number;
}

export interface SessionEvent {
  ts: number;
  kind: "prompt" | "edit" | "command" | "subagent" | "message";
  text: string;
  path?: string;
  ok?: boolean;
}

export interface Session {
  id: string;
  agent: Agent;
  file: string;
  cwd: string;
  /** Repository-relative worktree directory when the session ran in one. */
  worktree: string;
  branch: string;
  started: number;
  ended: number;
  intent: string;
  prompts: number;
  /** Each edited path with the time of its last edit. */
  edited: { path: string; ts: number; count: number }[];
  reads: number;
  /** Files read through the read tool, most read first. */
  read: { path: string; count: number }[];
  commands: Command[];
  outcome: string;
  subagents: number;
  events: SessionEvent[];
}

export interface SessionView extends Session {
  state: "working" | "ended";
}

const CACHE_VERSION = 12;
const MAX_EVENTS = 400;
const MAX_FILES = 80;
const MAX_BYTES = 64 * 1024 * 1024;
export const WORKING_MS = 5 * 60_000;

const TEST = /\b(bun|npm|pnpm|yarn)\s+(run\s+)?test\b|\bvitest\b|\bjest\b|\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b|\bplaywright\s+test\b/;
// A word inside a path or file name ("sgx-typecheck.log") is not the command.
const CHECK = /(?<![\w/.-])(tsc|typecheck|type-check|eslint|biome|ruff|mypy|cargo\s+check|go\s+vet)(?![\w.-])/;
const NOTE = /\bsgx\s+(v2\s+)?note\b/;
const WORKTREE = /^((?:\.worktrees|\.claude\/worktrees)\/[^/]+)(?:\/|$)/;
/** Lines that arrive as user turns but were written by the harness, not the person. */
/** Harness noise in a prompt (reminders, hook output, command wrappers) is not what was asked. */
export function cleanPrompt(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<(local-command-[a-z]+|command-[a-z]+)>[\s\S]*?<\/\1>/g, "")
    .replace(/<\/?pasted_content[^>]*>/g, "")
    .trim();
}

const HARNESS = /^(\[SYSTEM NOTIFICATION|<task-notification>|Tool loaded\.|Caveat:|\[Request interrupted)/;

/** What a shell line runs: its first line, so a heredoc body that mentions `bun test` is not a test run. */
/**
 * The command as the shell runs it: heredoc bodies are input, not commands, so they are dropped and
 * every other line is kept (a `bun test` after a heredoc still ran). Quoted text is an argument, not
 * a command: `sed -i 's|bun test|…|'` runs sed.
 */
const commandLine = (cmd: string): string => {
  const lines: string[] = [];
  let until: string | null = null;
  for (const line of cmd.split("\n")) {
    if (until !== null) {
      if (line.trim() === until) until = null;
      continue;
    }
    const heredoc = /<<-?\s*['"]?(\w+)['"]?/.exec(line);
    if (heredoc) until = heredoc[1]!;
    lines.push(line.replace(/<<-?\s*['"]?\w+['"]?.*$/, ""));
  }
  return lines.join(" ; ").replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
};

export interface TestSummary {
  /** Whether the run passed: false on a failure or when it ran zero tests; null when there is no summary. */
  ok: boolean | null;
  passed?: number;
  failed?: number;
  total?: number;
}

const n = (re: RegExp, text: string): number | undefined => {
  const m = re.exec(text);
  return m ? Number(m[1]) : undefined;
};

/** Counts from the summary line of bun, jest, vitest, pytest or cargo; undefined when none is printed. */
function testCounts(out: string): { passed: number; failed: number; total: number } | undefined {
  // bun: " 12 pass", " 1 fail", "Ran 13 tests across 2 files."
  const bunPass = n(/^\s*(\d+) pass\s*$/m, out);
  const bunFail = n(/^\s*(\d+) fail\s*$/m, out);
  if (bunPass !== undefined || bunFail !== undefined) {
    const passed = bunPass ?? 0;
    const failed = bunFail ?? 0;
    return { passed, failed, total: n(/^Ran (\d+) tests? across/m, out) ?? passed + failed + (n(/^\s*(\d+) skip\s*$/m, out) ?? 0) };
  }
  // jest: "Tests:       1 failed, 2 skipped, 5 passed, 8 total"
  const jest = /^Tests:\s+(.*\d+ total)/m.exec(out)?.[1];
  if (jest) return { passed: n(/(\d+) passed/, jest) ?? 0, failed: n(/(\d+) failed/, jest) ?? 0, total: n(/(\d+) total/, jest)! };
  // vitest: "      Tests  1 failed | 5 passed (6)"
  const vitest = /^\s*Tests\s+(.*\((\d+)\))\s*$/m.exec(out);
  if (vitest) return { passed: n(/(\d+) passed/, vitest[1]!) ?? 0, failed: n(/(\d+) failed/, vitest[1]!) ?? 0, total: Number(vitest[2]) };
  // cargo prints one "test result:" line per test binary.
  const cargo = [...out.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)];
  if (cargo.length) {
    const passed = cargo.reduce((a, m) => a + Number(m[1]), 0);
    const failed = cargo.reduce((a, m) => a + Number(m[2]), 0);
    return { passed, failed, total: passed + failed };
  }
  // pytest: "==== 1 failed, 5 passed in 0.12s ====", or "no tests ran in 0.01s"
  const pytest = /^=+ (.*) in [\d.]+s\b.*=+\s*$/m.exec(out)?.[1];
  if (pytest && /\b(passed|failed|no tests ran)\b/.test(pytest)) {
    const passed = n(/(\d+) passed/, pytest) ?? 0;
    const failed = (n(/(\d+) failed/, pytest) ?? 0) + (n(/(\d+) errors?/, pytest) ?? 0);
    return { passed, failed, total: passed + failed + (n(/(\d+) skipped/, pytest) ?? 0) };
  }
  return undefined;
}

/**
 * What a test run's own summary says, when it prints one. A run piped into `grep` or `tail` exits
 * with the pipe's status, so the summary is the better witness. A run of zero tests exits 0 under
 * most runners and is still not a pass.
 */
export function testSummary(output: string): TestSummary {
  const counts = testCounts(output);
  if (counts) return { ok: counts.failed === 0 && counts.passed > 0, ...counts };
  if (/^\(fail\) /m.test(output) || /^FAILED /m.test(output) || /\b[1-9]\d* failed\b.*\bin [\d.]+s\b/.test(output)) return { ok: false };
  if (/\b\d+ passed\b.*\bin [\d.]+s\b/.test(output)) return { ok: true };
  return { ok: null };
}

export const testOutcome = (output: string): boolean | null => testSummary(output).ok;

export function classify(raw: string): CommandKind {
  const cmd = commandLine(raw);
  if (NOTE.test(cmd)) return "note";
  if (TEST.test(cmd)) return "test";
  if (CHECK.test(cmd)) return "check";
  return "other";
}

/** The paths a test command names, so a review knows whether `bun test src/x` covered a file. */
export function testScope(raw: string): string[] {
  const m = /\btest\b(.*)$/.exec(commandLine(raw).split(/&&|\|\||;|\|/).find((part) => TEST.test(part)) ?? "");
  if (!m) return [];
  return m[1]!
    .split(/\s+/)
    .filter((t) => t && !t.startsWith("-") && /[/.]/.test(t) && !/^\d/.test(t))
    .map((t) => t.replace(/^\.\//, "").replace(/^["']|["']$/g, ""));
}

/** A slash command's name and arguments are the intent; `cleanPrompt` would drop both. */
export function promptText(raw: string): string {
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(raw)?.[1]?.trim();
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(raw)?.[1]?.trim();
  if (name && args) return `${name.startsWith("/") ? name : `/${name}`} ${args}`;
  const text = cleanPrompt(raw);
  if (!text || HARNESS.test(text) || text.startsWith("<")) return "";
  return text;
}

class Builder {
  s: Session;
  private pending = new Map<string, { cmd?: Command; event: SessionEvent }>();
  private edits = new Map<string, { ts: number; count: number }>();
  constructor(
    private readonly root: string,
    agent: Agent,
    file: string,
  ) {
    this.s = { id: file, agent, file, cwd: "", worktree: "", branch: "", started: 0, ended: 0, intent: "", prompts: 0, edited: [], reads: 0, read: [], commands: [], outcome: "", subagents: 0, events: [] };
  }

  at(ts: number): void {
    if (!ts) return;
    if (!this.s.started || ts < this.s.started) this.s.started = ts;
    if (ts > this.s.ended) this.s.ended = ts;
  }

  setCwd(cwd: string): void {
    if (this.s.cwd || !cwd) return;
    this.s.cwd = cwd;
    const rel = relative(this.root, cwd);
    const wt = WORKTREE.exec(rel);
    if (wt) this.s.worktree = wt[1]!;
  }

  /** Repository-relative path, or "" for anything outside the repository. */
  rel(p: string): string {
    if (!p) return "";
    const abs = isAbsolute(p) ? p : join(this.s.cwd || this.root, p);
    let r = relative(this.root, abs);
    if (r.startsWith("..") || isAbsolute(r)) return "";
    const wt = WORKTREE.exec(r);
    if (wt) r = r.slice(wt[0].length);
    return r;
  }

  private push(e: SessionEvent): void {
    if (this.s.events.length < MAX_EVENTS) this.s.events.push(e);
  }

  prompt(raw: string, ts: number): void {
    const text = promptText(raw);
    if (!text) return;
    this.at(ts);
    this.s.prompts++;
    if (!this.s.intent) this.s.intent = text.slice(0, 600);
    this.push({ ts, kind: "prompt", text: text.slice(0, 400) });
  }

  /** A goal set on the thread is the intent, even when the first typed prompt was "start it". */
  goal(text: string, ts: number): void {
    this.at(ts);
    if (!this.goalText) this.goalText = text.trim();
    this.push({ ts, kind: "prompt", text: `/goal ${text.trim()}`.slice(0, 400) });
  }
  private goalText = "";

  private messages: SessionEvent[] = [];
  message(text: string, ts: number): void {
    if (!text.trim()) return;
    this.at(ts);
    this.s.outcome = text.trim().slice(0, 2000);
    // Preserve recent replies without displacing prompts or edits from the event budget.
    this.messages.push({ ts, kind: "message", text: this.s.outcome.slice(0, 600) });
    if (this.messages.length > 24) this.messages.shift();
  }

  edit(path: string, ts: number): void {
    const rel = this.rel(path);
    if (!rel) return;
    this.at(ts);
    const prev = this.edits.get(rel);
    this.edits.set(rel, { ts: Math.max(ts, prev?.ts ?? 0), count: (prev?.count ?? 0) + 1 });
    this.push({ ts, kind: "edit", text: rel, path: rel });
  }

  private readCounts = new Map<string, number>();
  read(path = ""): void {
    this.s.reads++;
    const rel = this.rel(path);
    if (rel) this.readCounts.set(rel, (this.readCounts.get(rel) ?? 0) + 1);
  }

  command(cmd: string, ts: number, id?: string): void {
    const text = cmd.trim();
    if (!text) return;
    this.at(ts);
    const kind = classify(text);
    const c: Command = { ts, cmd: text.slice(0, 300), ok: true, unconfirmed: true, kind, scope: kind === "test" ? testScope(text) : [] };
    this.s.commands.push(c);
    const event: SessionEvent = { ts, kind: "command", text: c.cmd, ok: true };
    this.push(event);
    if (id) this.pending.set(id, { cmd: c, event });
  }

  subagent(text: string, ts: number): void {
    this.at(ts);
    this.s.subagents++;
    this.push({ ts, kind: "subagent", text: text.slice(0, 200) });
  }

  result(id: string, ok: boolean, output = ""): void {
    const p = this.pending.get(id);
    if (!p) return;
    if (p.cmd?.kind === "test" && output) {
      const t = testSummary(output);
      ok = t.ok ?? ok;
      if (t.total !== undefined) Object.assign(p.cmd, { passed: t.passed, failed: t.failed, total: t.total });
    }
    if (p.cmd) {
      p.cmd.ok = ok;
      delete p.cmd.unconfirmed;
    }
    p.event.ok = ok;
    this.pending.delete(id);
  }

  done(): Session {
    if (this.goalText && this.s.intent.length < 40) this.s.intent = `/goal ${this.goalText}`.slice(0, 600);
    this.s.edited = [...this.edits].map(([path, v]) => ({ path, ...v })).sort((a, b) => b.ts - a.ts);
    this.s.read = [...this.readCounts]
      .map(([path, count]) => ({ path, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 80);
    this.s.events.push(...this.messages);
    this.s.events.sort((a, b) => a.ts - b.ts);
    return this.s;
  }
}

const textBlocks = (content: unknown, types: string[]): string =>
  Array.isArray(content)
    ? content
        .filter((c: any) => c && types.includes(c.type) && typeof c.text === "string")
        .map((c: any) => c.text)
        .join("\n")
    : typeof content === "string"
      ? content
      : "";

/** One Claude Code transcript. Subagent turns (`isSidechain`) are counted, not followed. */
export function readClaude(text: string, file: string, root: string): Session | null {
  const b = new Builder(root, "claude", file);
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof m.sessionId === "string" && b.s.id === file) b.s.id = m.sessionId;
    if (typeof m.cwd === "string") b.setCwd(m.cwd);
    if (typeof m.gitBranch === "string" && m.gitBranch && m.gitBranch !== "HEAD") b.s.branch = m.gitBranch;
    if (m.isSidechain || m.isMeta) continue;
    const ts = Date.parse(m.timestamp ?? "") || 0;
    const msg = m.message;
    if (!msg) continue;
    if (m.type === "user") {
      if (typeof msg.content === "string") b.prompt(msg.content, ts);
      else if (Array.isArray(msg.content)) {
        for (const c of msg.content) if (c?.type === "tool_result" && typeof c.tool_use_id === "string") b.result(c.tool_use_id, !c.is_error, typeof c.content === "string" ? c.content : textBlocks(Array.isArray(c.content) ? c.content : [], ["text"]));
        const t = textBlocks(msg.content, ["text"]);
        if (t) b.prompt(t, ts);
      }
    } else if (m.type === "assistant" && Array.isArray(msg.content)) {
      const said = textBlocks(msg.content, ["text"]);
      if (said) b.message(said, ts);
      for (const c of msg.content) {
        if (c?.type !== "tool_use") continue;
        const input = c.input ?? {};
        switch (c.name) {
          case "Read":
            b.read(String(input.file_path ?? ""));
            break;
          case "Edit":
          case "Write":
          case "MultiEdit":
          case "NotebookEdit":
            b.edit(String(input.file_path ?? input.notebook_path ?? ""), ts);
            break;
          case "Bash":
            b.command(String(input.command ?? ""), ts, c.id);
            break;
          case "Task":
          case "Agent":
            b.subagent(String(input.description ?? input.prompt ?? "subagent"), ts);
            break;
        }
      }
    }
  }
  const s = b.done();
  return s.cwd && (s.intent || s.edited.length || s.commands.length) ? s : null;
}

// Inside a code-mode `exec` call the patch is a JS string literal, so its newlines arrive as `\\n`.
const PATCH_FILE = /\*\*\* (?:Add|Update|Delete) File: ([^\n\\"]+)/g;
const GOAL = /User set the goal: "([\s\S]*?)"\s*(?:User set goal status|<\/codex_internal_context>)/;
const EXEC_CMD = /\bcmd\s*:\s*"((?:[^"\\]|\\.)*)"/g;
const EXIT = /(?:Process exited with code|exit[_ ]code"?:?\s*)(\d+)/i;

/** One Codex rollout. Codex logs every session in one tree, so the caller filters by `cwd`. */
export function readCodex(text: string, file: string, root: string): Session | null {
  const b = new Builder(root, "codex", file);
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = Date.parse(m.timestamp ?? "") || 0;
    const p = m.payload ?? {};
    if (m.type === "session_meta") {
      // A sub-agent's rollout replays its parent's session_meta after its own: the first one is this file's.
      if (typeof p.id === "string" && b.s.id === file) b.s.id = p.id;
      if (typeof p.cwd === "string") b.setCwd(p.cwd);
      if (typeof p.git?.branch === "string") b.s.branch = p.git.branch;
      continue;
    }
    if (m.type === "turn_context" && typeof p.cwd === "string") b.setCwd(p.cwd);
    if (m.type !== "response_item") continue;
    if (p.type === "message" && p.role === "user") {
      const text = textBlocks(p.content, ["input_text", "text"]);
      const goal = GOAL.exec(text)?.[1];
      if (goal) b.goal(goal, ts);
      else b.prompt(text.replace(/^# AGENTS\.md instructions[\s\S]*$/, ""), ts);
    }
    else if (p.type === "message" && p.role === "assistant") b.message(textBlocks(p.content, ["output_text", "text"]), ts);
    else if (p.type === "custom_tool_call" || p.type === "function_call") {
      const input = typeof p.input === "string" ? p.input : typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments ?? {});
      for (const f of input.matchAll(PATCH_FILE)) b.edit(f[1]!.trim(), ts);
      const id = typeof p.call_id === "string" ? p.call_id : undefined;
      let parsed: any = null;
      try {
        parsed = JSON.parse(input);
      } catch {
        // custom tool input is code, not JSON
      }
      const direct = parsed && (typeof parsed.cmd === "string" ? parsed.cmd : Array.isArray(parsed.command) ? parsed.command.join(" ") : typeof parsed.command === "string" ? parsed.command : "");
      if (direct) b.command(direct, ts, id);
      else
        for (const c of input.matchAll(EXEC_CMD)) {
          let cmd = c[1]!;
          try {
            cmd = JSON.parse(`"${cmd}"`);
          } catch {
            // a JS escape JSON doesn't know; the raw text is close enough to show
          }
          b.command(cmd, ts, id);
        }
      if (p.name === "spawn_agent") b.subagent(String(parsed?.task_name ?? "agent"), ts);
    } else if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
      const out = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
      const code = EXIT.exec(out);
      if (typeof p.call_id === "string" && code) b.result(p.call_id, code[1] === "0", out);
    }
  }
  const s = b.done();
  if (!s.cwd || !(s.cwd === root || s.cwd.startsWith(`${root}/`))) return null;
  return s.intent || s.edited.length || s.commands.length ? s : null;
}

/** Claude Code names a project directory after its path with every other character hyphenated. */
export const claudeSlug = (root: string): string => root.replaceAll(/[^A-Za-z0-9]/g, "-");

interface SourceFile {
  path: string;
  agent: Agent;
  size: number;
  mtime: number;
}

/** Transcript files that can belong to this repository or a worktree inside it, newest first. */
export function transcriptSources(root: string, home = homedir()): SourceFile[] {
  const out: SourceFile[] = [];
  const add = (path: string, agent: Agent): void => {
    try {
      const st = statSync(path);
      if (st.size <= MAX_BYTES) out.push({ path, agent, size: st.size, mtime: st.mtimeMs });
    } catch {
      // vanished between listing and stat
    }
  };
  const projects = join(home, ".claude", "projects");
  const slug = claudeSlug(root);
  if (existsSync(projects)) {
    for (const dir of readdirSync(projects)) {
      if (dir !== slug && !dir.startsWith(`${slug}--`)) continue;
      const full = join(projects, dir);
      for (const f of readdirSync(full)) if (f.endsWith(".jsonl")) add(join(full, f), "claude");
    }
  }
  const codex = join(home, ".codex", "sessions");
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || !existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name.endsWith(".jsonl")) add(p, "codex");
    }
  };
  try {
    walk(codex, 0);
  } catch {
    // an unreadable sessions tree is no evidence
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

const HEAD_BYTES = 64 * 1024;

/** The first `cwd` in a Codex rollout, from its first 64 KB; null when there is none there. */
export function codexCwd(path: string): string | null {
  let head = "";
  try {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      head = buf.subarray(0, readSync(fd, buf, 0, HEAD_BYTES, 0)).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(head);
  if (!m) return null;
  try {
    return JSON.parse(m[1]!) as string;
  } catch {
    return null;
  }
}

const underRoot = (cwd: string | null, root: string): boolean => cwd !== null && (cwd === root || cwd.startsWith(`${root}/`));

interface Cache {
  version: number;
  files: Record<string, { size: number; mtime: number; session: Session | null }>;
}

const cachePath = (root: string): string => join(root, ".sgx", "v2", "sessions.json");

/**
 * Sessions in this repository, newest first. Each transcript is parsed once per size and mtime;
 * the parsed sessions are cached under `.sgx/v2/`, which is local and rebuildable.
 */
export function readSessions(root: string, opts: { home?: string; limit?: number; now?: number } = {}): SessionView[] {
  const now = opts.now ?? Date.now();
  const path = cachePath(root);
  let cache: Cache = { version: CACHE_VERSION, files: {} };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Cache;
    if (raw.version === CACHE_VERSION) cache = raw;
  } catch {
    // no cache yet
  }
  const next: Cache = { version: CACHE_VERSION, files: {} };
  const sessions: SessionView[] = [];
  let parsedCodex = 0;
  for (const src of transcriptSources(root, opts.home)) {
    if (sessions.length >= (opts.limit ?? MAX_FILES)) break;
    const hit = cache.files[src.path];
    let session: Session | null;
    if (hit && hit.size === src.size && hit.mtime === src.mtime) session = hit.session;
    else {
      // Codex keeps every repository's sessions in one tree. The first cwd, in the session_meta
      // line at the top, decides whose a rollout is, so another repository's is never read past it.
      if (src.agent === "codex" && ++parsedCodex > 400) continue;
      if (src.agent === "codex" && !underRoot(codexCwd(src.path), root)) session = null;
      else {
        let text: string;
        try {
          text = readFileSync(src.path, "utf8");
        } catch {
          continue;
        }
        session = src.agent === "claude" ? readClaude(text, src.path, root) : readCodex(text, src.path, root);
      }
    }
    next.files[src.path] = { size: src.size, mtime: src.mtime, session };
    if (session) sessions.push({ ...session, state: now - src.mtime < WORKING_MS ? "working" : "ended" });
  }
  try {
    mkdirSync(join(root, ".sgx", "v2"), { recursive: true });
    writeFileSync(path, JSON.stringify(next));
  } catch {
    // a read-only checkout still answers, it just parses again next time
  }
  return sessions.sort((a, b) => b.ended - a.ended);
}

/** The last test run after `since` that ran `testFile`: the whole suite, or a filter naming it. */
export function testRunAfter(sessions: Session[], testFile: string, since: number): Command | null {
  let best: Command | null = null;
  for (const s of sessions)
    for (const c of s.commands) {
      if (c.kind !== "test" || c.ts < since) continue;
      // `bun test <filter>` runs every test file whose path contains the filter.
      if (c.scope.length && !c.scope.some((p) => testFile.includes(p))) continue;
      if (!best || c.ts > best.ts) best = c;
    }
  return best;
}
