import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { ingestRecall } from "../recall/ingest.ts";
import { pasteLine, recall, sessionLinks } from "../recall/query.ts";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { check, renderCheck, type Finding } from "../analysis/check.ts";
import type { Command } from "../cli.ts";
import { openGraph, SGX_DIR, type Graph } from "../db/graph.ts";
import { coverage } from "../semantic/store.ts";
import { indexRepo } from "../index/indexer.ts";
import { repoMap } from "../render/map.ts";
import { DEFERRED_LINE, ROUTING_LINE } from "../mcp/instructions.ts";
import { readGuidance } from "../improve/guidance.ts";
import { resetLedgers } from "../watch/ledger.ts";
import { guard, guardMode, normalise, type ReadTally } from "./guard.ts";
import { decideTransparent } from "./transparent.ts";
import { loadState, recordCall, saveState, WIDE_PROMPT, wideNote } from "./adaptive.ts";
import { agentCommand, SYNC_ARGS, selfCommand } from "./init.ts";
import { pluginPlan } from "./plugin.ts";
import { postTool } from "./trace.ts";
import { preEditBrief, readPrefetch } from "./brief.ts";
import { mapPreEdit, mapSessionDigest, mapShell, mapTouch } from "../map/hooks.ts";
import { launchFailure, logLaunch } from "./launch.ts";

/**
 * The JSON a hook receives on stdin; every field is optional because hooks must never fail on shape.
 * Claude Code and Codex share this contract (`tool_name`, `tool_input`, and `hookSpecificOutput` on
 * the way back), so one implementation serves both — they differ only in which key holds the path.
 */
interface HookInput {
  source?: string;
  session_id?: string;
  /** Claude Code: the id of this tool call, the same for both of a twin pair of hooks. */
  tool_use_id?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: { file_path?: unknown; notebook_path?: unknown; path?: unknown } & Record<string, unknown>;
  /** PostToolUse only: what the tool returned. MCP results arrive as text or content blocks. */
  tool_response?: unknown;
  /** UserPromptSubmit only: what the user typed or pasted. */
  prompt?: string;
}

/**
 * Claude Code and Codex write the hook JSON and close stdin in one go, so the read ends at once. A
 * caller that leaves stdin open — a shell pipeline, someone running the hook by hand — would otherwise
 * block forever, so the wait is bounded and a stdin that never closes is treated as no input.
 */
const STDIN_WAIT_MS = 2_000;

async function readInput(): Promise<HookInput> {
  if (process.stdin.isTTY) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      Bun.stdin.text(),
      new Promise<null>((done) => {
        timer = setTimeout(() => done(null), STDIN_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    if (raw === null) return {};
    const text = raw.trim();
    const parsed: unknown = text ? JSON.parse(text) : {};
    return parsed && typeof parsed === "object" ? (parsed as HookInput) : {};
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

/** Two hooks for one event (the repo's `.claude/settings.json` and the user's) fire within this window. */
export const TWIN_WINDOW_MS = 20_000;

/**
 * Whether this process is the one to answer a hook event. `sgx init` installs hooks in the project
 * and `sgx init --global` in the user's settings, so in a repository with both, Claude Code runs
 * every hook twice and the repo map (~1.5k tok) reached the agent twice. The first to claim the
 * event (same session, same kind, same target, within TWIN_WINDOW_MS) answers; its twin stays quiet.
 * No session id, or no writable `.sgx`, means no dedup: an answer twice beats none.
 */
export function claimEvent(root: string, which: string, input: HookInput, target = "", now = Date.now()): boolean {
  if (!input.session_id) return true;
  try {
    const dir = join(root, SGX_DIR, "hooks");
    mkdirSync(dir, { recursive: true });
    // Markers older than an hour are of sessions long gone.
    for (const old of readdirSync(dir)) {
      try {
        if (now - statSync(join(dir, old)).mtimeMs > 3_600_000) unlinkSync(join(dir, old));
      } catch {}
    }
    const name = `${which}-${Bun.hash(`${input.session_id}\0${input.source ?? ""}\0${target}`).toString(36)}`;
    const file = join(dir, name);
    try {
      closeSync(openSync(file, "wx"));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return true;
    }
    // A marker from an earlier event of the same shape (a second `compact`, say) is stale: take it over.
    if (now - statSync(file).mtimeMs > TWIN_WINDOW_MS) {
      utimesSync(file, new Date(now), new Date(now));
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Characters of plain prompt before it is checked against earlier sessions. */
export const PASTE_PROMPT = 200;

/** The pasted blocks of a prompt, or the whole prompt when it is one long paragraph; empty for a short ask. */
export function pastedText(prompt: string): string {
  const blocks = [...prompt.matchAll(/<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/g)].map((m) => m[1]!.trim()).filter(Boolean);
  if (blocks.length > 0) return blocks.join("\n");
  return prompt.length >= PASTE_PROMPT ? prompt : "";
}

/**
 * UserPromptSubmit: a prompt carrying text pasted from an earlier session gets one line naming that
 * session and the handles it touched — ids and handles only, never the transcript's text.
 */
export async function promptSubmit(root: string, input: HookInput, opts: { auto?: boolean } = {}): Promise<string> {
  // Auto mode: a prompt about the whole repository makes the session wide before the first call.
  let note = "";
  if (opts.auto && input.session_id && WIDE_PROMPT.test(String(input.prompt ?? ""))) {
    const state = loadState(root, input.session_id);
    if (!state.told) {
      const self = agentCommand();
      note = wideNote([self.command, ...self.args].join(" "));
      saveState(root, input.session_id, { ...state, wide: true, told: true });
    }
  }
  const paste = pastedText(String(input.prompt ?? ""));
  if (!paste) return note;
  const graph = openGraph(root);
  try {
    await ingestRecall(graph, { skip: ["commits", "branches"] });
    const [best] = recall(graph, paste, { limit: 1, ...(input.session_id ? { excludeSession: input.session_id } : {}) });
    if (!best || best.similarity < 0.6) return note;
    // The turn that was pasted is often pure prose; the rest of its session names the code.
    if (best.links.length === 0 && best.session) best.links = sessionLinks(graph, best.session);
    return [pasteLine(best), note].filter(Boolean).join("\n\n");
  } finally {
    graph.close();
  }
}

/**
 * The repo map's budget at session start: half of `sgx map`'s. It is paid on every turn of the
 * session (docs/token-budget.md, phase 6: the SessionStart output was the largest fixed cost), and
 * `outline` answers the rest when the agent needs it.
 */
export const START_MAP_BUDGET = 750;

/** `SGX_START_MAP_BUDGET` overrides it; 0 leaves the map out (`outline .` is one call away). */
export const startMapBudget = (env: Record<string, string | undefined> = process.env): number => {
  const n = Number(env.SGX_START_MAP_BUDGET);
  return env.SGX_START_MAP_BUDGET !== undefined && Number.isFinite(n) && n >= 0 ? Math.floor(n) : START_MAP_BUDGET;
};

/** Repo map plus open errors, printed as plain text (SessionStart stdout becomes context); on `compact` the ledger is reset first. */
export async function sessionStart(root: string, input: HookInput, opts: { transparent?: boolean } = {}): Promise<string> {
  const graph = openGraph(root);
  try {
    // The MCP server indexes the same database while the session starts. A lock here is that indexing,
    // and the map from the last index beats none: before, the lock threw and the agent got no map.
    await indexRepo(graph).catch((err) => console.error("sgx index:", err instanceof Error ? err.message : err));
    // The session that just ended becomes searchable before this one asks about it (docs/recall.md).
    await ingestRecall(graph).catch((err) => console.error("sgx recall:", err instanceof Error ? err.message : err));
    if (input.source === "compact") resetLedgers(graph);
    // Transparent mode (docs/transparent.md) adds nothing the agent did not ask for: no map unless set.
    const budget = opts.transparent ? (process.env.SGX_START_MAP_BUDGET === undefined ? 0 : startMapBudget()) : startMapBudget();
    const map = budget > 0 ? repoMap(graph, { budget }) : null;
    const errors = (await check(graph, { mode: "diff" })).findings.filter((f) => f.severity === "error");
    // Clients that ignore the MCP server instructions still read this; the map alone does not redirect grep.
    // A client that defers MCP tools has none loaded when the first search happens; say to load them.
    // Claude Code (CLAUDE_PROJECT_DIR is set for its hooks) has both lines in the MCP server instructions.
    const claude = Boolean(process.env.CLAUDE_PROJECT_DIR) || opts.transparent === true;
    const lines = [...(claude ? [] : [ROUTING_LINE, DEFERRED_LINE]), ...(map ? [...(claude ? [] : [""]), map.text] : [])];
    if (errors.length > 0) lines.push("", `open errors (${errors.length}):`, ...errors.map(findingLine));
    const stale = opts.transparent ? "" : staleNote(graph);
    if (stale) lines.push("", stale);
    // The same learned block the MCP server carries, for clients that ignore server instructions.
    // Claude Code reads them, so there it would arrive twice.
    const learned = claude ? "" : readGuidance(root);
    if (learned) lines.push("", learned);
    const digest = mapSessionDigest(graph, input.source === "compact");
    if (digest) lines.push("", digest);
    return lines.join("\n");
  } finally {
    graph.close();
  }
}

const findingLine = (f: Finding): string => `error ${f.rule} ${f.line === null ? f.path : `${f.path}:${f.line}`} ${f.message}`;

/** Concepts drift as code is edited, and nothing re-judges automatically. Say so once per session. */
function staleNote(graph: Graph): string {
  const c = coverage(graph);
  if (c.judged === 0) return c.eligible > 0 ? `semantic layer: not built (${c.eligible.toLocaleString("en-US")} symbols) — \`sgx enrich\`` : "";
  if (c.stale === 0) return "";
  return `semantic layer: ${c.stale.toLocaleString("en-US")} of ${(c.judged + c.stale).toLocaleString("en-US")} symbols are stale — \`sgx enrich\``;
}

/** Symlinks resolved (macOS temp dirs live behind one), tolerating a file that no longer exists. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

/** The repo-relative path a hook's tool input names, or "" when it is outside the repository. */
function repoPath(root: string, raw: unknown): string {
  if (typeof raw !== "string" || raw === "") return "";
  const rel = relative(real(root), real(isAbsolute(raw) ? raw : resolve(root, raw))).replaceAll("\\", "/");
  return rel === "" || rel.startsWith("../") || rel === ".." ? "" : rel;
}

/**
 * Re-index just the edited file, run `check --file`, and return the hook JSON when there are findings
 * (`""` when clean, or when the edit is outside the repo). Once indexed, only the given file is touched: no directory walk, no git mining.
 */
export async function postEdit(root: string, input: HookInput): Promise<string> {
  const raw = input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path;
  if (typeof raw !== "string" || raw === "") return "";
  const rel = relative(real(root), real(isAbsolute(raw) ? raw : resolve(root, raw))).replaceAll("\\", "/");
  if (rel === "" || rel.startsWith("../") || rel === "..") return "";
  if (input.session_id) forgetReads(root, input.session_id, rel);
  const graph = openGraph(root);
  try {
    // A repo that was never indexed gets the full pass once; after that only the edited file is touched.
    const empty = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files").get()!.n === 0;
    await indexRepo(graph, empty ? {} : { files: [rel], skipGit: true });
    mapTouch(graph, rel, "edit", input.session_id);
    const result = await check(graph, { mode: "diff", file: rel });
    if (result.findings.length === 0) return "";
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `sgx check ${rel}\n${renderCheck(result)}` } });
  } finally {
    graph.close();
  }
}

const USAGE = "usage: sgx hook session-start | post-edit | pre-tool | post-tool | post-shell | prompt | pre-edit | post-read [--git-only] [--plugin]  (reads Claude Code's hook JSON on stdin)";
const SUBS = new Set(["session-start", "post-edit", "pre-tool", "post-tool", "post-shell", "prompt", "pre-edit", "post-read"]);

/** The pre-edit brief as hook JSON: `additionalContext` on PreToolUse, empty when there is nothing to say. */
function preEdit(root: string, input: HookInput): string {
  const graph = openGraph(root);
  try {
    const rel = repoPath(root, input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path);
    const verdict = rel ? mapPreEdit(graph, rel, input.session_id) : { allow: true as const };
    if (!verdict.allow) return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: verdict.reason } });
    const text = preEditBrief(root, graph, { session: input.session_id, path: input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path, oldString: input.tool_input?.old_string, newString: input.tool_input?.new_string, edits: input.tool_input?.edits });
    return text ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } }) : "";
  } finally {
    graph.close();
  }
}

/** The prefetch after a Read, as PostToolUse `additionalContext`. */
function postRead(root: string, input: HookInput): string {
  const graph = openGraph(root);
  try {
    const rel = repoPath(root, input.tool_input?.file_path ?? input.tool_input?.path);
    if (rel) mapTouch(graph, rel, "read", input.session_id);
    const text = readPrefetch(root, graph, { session: input.session_id, path: input.tool_input?.file_path ?? input.tool_input?.path });
    return text ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text } }) : "";
  } finally {
    graph.close();
  }
}

/**
 * What a session has read of each file in ranges, kept beside the twin-hook markers (and swept with
 * them an hour after the session goes quiet). Entries are keyed by tool call, so when the project and
 * user hooks both see the same Read it is counted once. Any failure reads as nothing read yet.
 */
const readsFile = (root: string, session: string): string => join(root, SGX_DIR, "hooks", `reads-${Bun.hash(session).toString(36)}.json`);

/**
 * An edit starts a file's tally over: reading it again to check or continue the edit is not the
 * whole file in chunks, and a refactor that moves code re-reads what it just changed.
 */
export function forgetReads(root: string, session: string, path: string): void {
  try {
    const file = readsFile(root, session);
    const all = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (!(path in all)) return;
    delete all[path];
    writeFileSync(file, JSON.stringify(all));
  } catch {}
}

export function sessionReads(root: string, session: string, call: string = crypto.randomUUID()): ReadTally {
  const file = readsFile(root, session);
  const load = (): Record<string, Record<string, number>> => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return {};
    }
  };
  return {
    seen: (path) => Object.entries(load()[path] ?? {}).reduce((sum, [id, n]) => (id === call ? sum : sum + n), 0),
    add: (path, lines) => {
      try {
        const all = load();
        (all[path] ??= {})[call] = lines;
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(all));
      } catch {}
    },
  };
}

/**
 * The guard, as a Claude Code / Codex `PreToolUse` hook (docs/guard.md). A deny names the sgx
 * equivalent; a nudge rides along as context; an allow prints nothing, so the client carries on as
 * if there were no hook — the guard never grants a permission, it only withholds one.
 */
/**
 * The transparent guard (docs/transparent.md): a search sgx can reproduce is rewritten into
 * `sgx search` before it runs, the built-in Grep is answered inside its denial, and the rest runs.
 * A rewrite is only ever into sgx's own read-only commands, so it is allowed without a prompt.
 */
export function preToolTransparent(root: string, input: HookInput, mode?: string): string {
  const tool = input.tool_name ?? "";
  const toolInput = input.tool_input ?? {};
  const call = normalise(tool, toolInput);
  const self = agentCommand();
  const reads = call.kind === "read" && input.session_id ? sessionReads(root, input.session_id, input.tool_use_id) : undefined;
  const cwd = typeof input.cwd === "string" ? input.cwd : root;
  const d = decideTransparent(tool, toolInput, call, root, { cli: [self.command, ...self.args], cwd, ...(reads ? { reads } : {}), ...(mode ? { mode } : {}) });
  if (d.action === "rewrite") {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: d.reason, updatedInput: { ...toolInput, command: d.command } } });
  }
  if (d.action === "deny") return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: d.reason } });
  if (d.action === "nudge") return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: d.reason } });
  return "";
}

/**
 * Auto mode (src/claude/adaptive.ts): transparent until the session turns wide, then one note
 * naming sgx's shell commands, and the classic read rule. Each call is counted once, even when a
 * project and a user hook both see it.
 */
export function preToolAuto(root: string, input: HookInput, mode?: string): string {
  const tool = input.tool_name ?? "";
  const toolInput = input.tool_input ?? {};
  const call = normalise(tool, toolInput);
  const self = agentCommand();
  const cli = [self.command, ...self.args];
  const session = input.session_id;
  const state = session ? loadState(root, session) : null;
  const id = input.tool_use_id ?? "";
  if (state && !(id && state.ids?.includes(id))) {
    recordCall(state, call);
    if (id) state.ids = [...(state.ids ?? []).slice(-49), id];
  }
  const note = state && state.wide && !state.told ? wideNote(cli.join(" ")) : "";
  if (state && note) state.told = true;
  if (state && session) saveState(root, session, state);
  const reads = call.kind === "read" && session ? sessionReads(root, session, input.tool_use_id) : undefined;
  const cwd = typeof input.cwd === "string" ? input.cwd : root;
  const d = decideTransparent(tool, toolInput, call, root, { cli, cwd, wide: state?.wide === true, ...(reads ? { reads } : {}), ...(mode ? { mode } : {}) });
  const extra = note ? { additionalContext: note } : {};
  if (d.action === "rewrite") {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: d.reason, updatedInput: { ...toolInput, command: d.command }, ...extra } });
  }
  if (d.action === "deny") return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: note ? `${d.reason}\n\n${note}` : d.reason } });
  const context = [d.action === "nudge" ? d.reason : "", note].filter(Boolean).join("\n\n");
  return context ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context } }) : "";
}

export function preTool(root: string, input: HookInput, mode?: string): string {
  const call = normalise(input.tool_name ?? "", input.tool_input ?? {});
  const self = agentCommand();
  const reads = call.kind === "read" && input.session_id ? sessionReads(root, input.session_id, input.tool_use_id) : undefined;
  const decision = guard(root, call, { mode: guardMode(mode), cli: [self.command, ...self.args].join(" "), cwd: typeof input.cwd === "string" ? input.cwd : root, ...(reads ? { reads } : {}) });
  if (decision.action === "deny") {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: decision.reason } });
  }
  if (decision.action === "nudge") return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: decision.reason } });
  return "";
}

/**
 * Whether the hook should run here at all. Globally installed hooks (`sgx init --global`) fire in
 * every directory an agent is started in, including `$HOME` and scratch dirs, and indexing those is
 * wrong — so with `--git-only` the hook is silent unless this is a git repository or already has a
 * graph. `SGX_DISABLE` turns sgx off anywhere, global wiring or not.
 */
/**
 * PostToolUse / PostToolUseFailure on Bash: when a line meant to run sgx never ran it, say so with
 * the form that works, and log it for `sgx improve` (src/claude/launch.ts). Without this an agent
 * reads the error and falls back to grep for the rest of the session (seen 2026-09-21:
 * `SGX="bun cli.ts"; $SGX search x`, which zsh runs as one file name). Silent for every other
 * command, and for an sgx call that ran, whatever it printed.
 */
export function postShell(root: string, input: HookInput & { error?: unknown }): string {
  const command = String(input.tool_input?.command ?? "");
  const r = input.tool_response;
  const text = [typeof r === "string" ? r : r && typeof r === "object" ? [(r as Record<string, unknown>).stdout, (r as Record<string, unknown>).stderr].filter((v) => typeof v === "string").join("\n") : "", typeof input.error === "string" ? input.error : ""].join("\n");
  if (existsSync(join(root, SGX_DIR, "graph.db"))) {
    const graph = openGraph(root);
    try {
      mapShell(graph, command, input.error === undefined, input.session_id);
    } finally {
      graph.close();
    }
  }
  const error = launchFailure(command, text);
  if (!error) return "";
  logLaunch(root, { ts: Date.now(), session: input.session_id ?? "", command, error });
  const cli = [agentCommand().command, ...agentCommand().args].join(" ");
  const context = [
    `That sgx call never ran: ${error}`,
    `Run it inline as \`${cli} search <text>\` (or find, outline, show) — not through a shell variable, which zsh keeps as one word. Retry it before reaching for grep, cat or sed.`,
  ].join("\n");
  return JSON.stringify({ hookSpecificOutput: { hookEventName: input.error !== undefined ? "PostToolUseFailure" : "PostToolUse", additionalContext: context } });
}

export function hookApplies(root: string, gitOnly: boolean): boolean {
  if (process.env.SGX_DISABLE) return false;
  if (!gitOnly) return true;
  return existsSync(join(root, ".git")) || existsSync(join(root, SGX_DIR));
}

export const hookCommand: Command = {
  summary: "Claude Code hooks: session-start, post-edit",
  owner: "T7",
  async run(ctx) {
    const [which = ""] = ctx.args;
    // From the `sgx` plugin (docs/plugin.md): its hooks are static, so the mode is decided here.
    const plugin = ctx.args.includes("--plugin");
    if (plugin && !hookApplies(ctx.root, true)) return 0;
    const plan = plugin ? pluginPlan(ctx.root, which) : null;
    if (plugin && !plan) return 0;
    if (plugin && which === "source-sync") {
      const self = selfCommand();
      Bun.spawnSync([self.command, ...self.args, ...SYNC_ARGS], { cwd: ctx.root, stdout: "inherit", stderr: "inherit" });
      return 0;
    }
    const gitOnly = plugin || ctx.args.includes("--git-only");
    const auto = plan ? plan.auto : ctx.args.includes("--auto");
    const transparent = auto || (plan ? plan.transparent : ctx.args.includes("--transparent"));
    const modeAt = ctx.args.indexOf("--mode");
    const mode = modeAt >= 0 ? ctx.args[modeAt + 1] : undefined;
    if (!SUBS.has(which)) {
      console.error(USAGE);
      return 2;
    }
    if (!hookApplies(ctx.root, gitOnly)) return 0;
    try {
      const input = await readInput();
      // Project and user settings can both install the hook: only one of the twins answers.
      const target =
        which === "post-edit" || which === "pre-edit" || which === "post-read" ? String(input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path ?? "")
        : which === "prompt" ? String(Bun.hash(String(input.prompt ?? "")))
        : "";
      if ((which === "session-start" || which === "post-edit" || which === "prompt" || which === "pre-edit" || which === "post-read") && !claimEvent(ctx.root, which, input, target)) return 0;
      const text =
        which === "session-start" ? await sessionStart(ctx.root, input, { transparent })
        : which === "pre-tool" ? (auto ? preToolAuto(ctx.root, input, mode) : transparent ? preToolTransparent(ctx.root, input, mode) : preTool(ctx.root, input, mode))
        : which === "post-tool" ? postTool(ctx.root, input)
        : which === "post-shell" ? postShell(ctx.root, input)
        : which === "pre-edit" ? preEdit(ctx.root, input)
        : which === "post-read" ? postRead(ctx.root, input)
        : which === "prompt" ? await promptSubmit(ctx.root, input, { auto })
        : await postEdit(ctx.root, input);
      if (text) ctx.out(text);
    } catch (err) {
      // A hook must never break the agent's turn: report on stderr and succeed.
      console.error(`sgx hook ${which}:`, err instanceof Error ? err.message : err);
    }
    return 0;
  },
};
