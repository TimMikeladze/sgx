/**
 * `sgx init`: wire the hooks and the MCP server into Claude Code, Codex and opencode for this repository.
 * Existing entries are kept, sgx's own are added only when missing, so a second run changes
 * nothing. The one exception: a PreToolUse matcher an older sgx wrote is widened to the current one. Without `--global` nothing outside the repository is touched, and `--dry-run` writes nothing at all.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { assertWithinRepo, selfCommand, shellQuote } from "./self.ts";
import { agentsBlock, AGENTS_END, AGENTS_START, allowInSgxGitignore, NOTES_INDEX, readNotes, writeNotesIndex, type Note } from "./notes.ts";

export const MCP_ID = "sgx";
/** The id the MCP server had while it ran beside v1; init replaces it and eject removes it. */
const LEGACY_MCP_ID = "sgx-v2";
/**
 * Claude's read and edit tools, Codex's `apply_patch`, and `Bash` for files read with `cat`, `sed` or
 * `rg` (Claude Code's Code Mode reports a REPL `$` command as `Bash` too): every way an agent opens
 * or changes a file. `Grep`, and `rg` or `grep` in `Bash`, also bring sgx's matches for the search.
 */
export const TOUCH_MATCHER = "Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch|Bash|Grep";
/** Matchers earlier versions of `init` wrote; `init` replaces them with {@link TOUCH_MATCHER}. */
const OLD_TOUCH_MATCHERS = ["Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch", "Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch|Bash"];

type Json = Record<string, any>;
export interface Self {
  command: string;
  args: string[];
}

const hookLine = (self: Self): string => [self.command, ...self.args, "hook"].map(shellQuote).join(" ");
/** The hook as this sgx writes it: the command ends in `hook`. */
const isOurs = (h: Json): boolean => typeof h?.command === "string" && /(?:sgx(?:\.sh)?|cli\.ts)'?\s+hook$/.test(h.command);
/** Any sgx hook, including v1's (`hook session-start`, `hook pre-edit`) and the `v2 hook` of the side-by-side release. */
const isSgxHook = (h: Json): boolean => typeof h?.command === "string" && /(?:sgx(?:\.sh)?|cli\.ts)'?\s+(?:v2\s+)?hook\b/.test(h.command);
/** Whether an sgx hook handler sits under `[[hooks.<event>.hooks]]` in a Codex config. */
const codexHasHook = (toml: string, event: string): boolean =>
  new RegExp(`\\[\\[hooks\\.${event}\\.hooks\\]\\][^\\[]*?command = "[^"\\n]*(?:sgx(?:\\.sh)?|cli\\.ts) hook"`).test(toml);
const CODEX_ANY_HOOK = /(?:sgx(?:\.sh)?|cli\.ts) (?:v2 )?hook\b/;

/**
 * Add the three hook entries to a Claude Code settings object. Older sgx hooks (v1's, or `v2 hook`)
 * would run commands that no longer exist, so they are taken out; everything else is left as it is.
 */
export function mergeClaudeSettings(settings: Json, self: Self = selfCommand()): { settings: Json; changes: string[] } {
  const out: Json = structuredClone(settings ?? {});
  out.hooks ??= {};
  const changes: string[] = [];
  for (const [event, list] of Object.entries(out.hooks as Record<string, Json[]>)) {
    if (!Array.isArray(list)) continue;
    const kept = list
      .map((entry) => (Array.isArray(entry?.hooks) ? { ...entry, hooks: entry.hooks.filter((h: Json) => isOurs(h) || !isSgxHook(h)) } : entry))
      .filter((entry) => !Array.isArray(entry?.hooks) || entry.hooks.length > 0);
    if (kept.length === list.length && kept.every((e, i) => e.hooks?.length === list[i]?.hooks?.length)) continue;
    changes.push(`remove an older sgx hook from hooks.${event}`);
    if (kept.length) out.hooks[event] = kept;
    else delete out.hooks[event];
  }
  const want: [string, string | undefined][] = [
    ["SessionStart", undefined],
    ["UserPromptSubmit", undefined],
    ["PreToolUse", TOUCH_MATCHER],
  ];
  for (const [event, matcher] of want) {
    const list: Json[] = Array.isArray(out.hooks[event]) ? out.hooks[event] : [];
    const ours = list.find((entry) => Array.isArray(entry?.hooks) && entry.hooks.some(isOurs));
    if (ours) {
      if (matcher && OLD_TOUCH_MATCHERS.includes(ours.matcher)) {
        ours.matcher = matcher;
        changes.push(`update hooks.${event} matcher → ${matcher}`);
      }
      continue;
    }
    list.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: hookLine(self) }] });
    out.hooks[event] = list;
    changes.push(`add hooks.${event}${matcher ? ` (${matcher})` : ""} → ${hookLine(self)}`);
  }
  return { settings: out, changes };
}

export function mergeMcpJson(mcp: Json, self: Self = selfCommand()): { mcp: Json; changes: string[] } {
  const out: Json = structuredClone(mcp ?? {});
  out.mcpServers ??= {};
  const changes: string[] = [];
  if (out.mcpServers[LEGACY_MCP_ID]) {
    delete out.mcpServers[LEGACY_MCP_ID];
    changes.push(`remove mcpServers.${LEGACY_MCP_ID}`);
  }
  // v1's own entry has the same id and the same `mcp` argument, so it now starts this server.
  if (out.mcpServers[MCP_ID]) return { mcp: out, changes };
  out.mcpServers[MCP_ID] = { command: self.command, args: [...self.args, "mcp"] };
  changes.push(`add mcpServers.${MCP_ID} → ${[self.command, ...self.args, "mcp"].map(shellQuote).join(" ")}`);
  return { mcp: out, changes };
}

const tomlString = (s: string): string => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/**
 * Append the blocks Codex's `.codex/config.toml` is missing. TOML is appended to, never rewritten.
 * `wiredElsewhere` names events whose sgx hook already sits in the matching `hooks.json`, which
 * Codex also reads, so the hook isn't added twice.
 */
export function mergeCodexToml(toml: string, self: Self = selfCommand(), wiredElsewhere: readonly string[] = []): { toml: string; changes: string[] } {
  const blocks: string[] = [];
  const changes: string[] = [];
  if (!new RegExp(`^\\s*\\[mcp_servers\\.${MCP_ID.replace("-", "\\-")}\\]`, "m").test(toml)) {
    blocks.push([`[mcp_servers.${MCP_ID}]`, `command = ${tomlString(self.command)}`, `args = [${[...self.args, "mcp"].map(tomlString).join(", ")}]`, "startup_timeout_sec = 30"].join("\n"));
    changes.push(`add mcp_servers.${MCP_ID}`);
  }
  // Each event is checked on its own, so a config wired before Codex had UserPromptSubmit gains it.
  const cmd = tomlString(hookLine(self));
  const events: [string, string | null][] = [["SessionStart", "startup|resume"], ["UserPromptSubmit", null], ["PreToolUse", TOUCH_MATCHER]];
  for (const [event, matcher] of events) {
    if (codexHasHook(toml, event) || wiredElsewhere.includes(event)) continue;
    blocks.push([`[[hooks.${event}]]`, ...(matcher ? [`matcher = ${tomlString(matcher)}`] : []), "", `[[hooks.${event}.hooks]]`, 'type = "command"', `command = ${cmd}`].join("\n"));
    changes.push(`add hooks.${event}${matcher && event === "PreToolUse" ? ` (${matcher})` : ""}`);
  }
  // A PreToolUse block an earlier init wrote keeps its place; only its matcher line changes.
  for (const old of OLD_TOUCH_MATCHERS) {
    const line = `matcher = ${tomlString(old)}`;
    const at = toml.indexOf(line);
    if (at >= 0 && codexHasHook(toml.slice(at), "PreToolUse")) {
      toml = toml.slice(0, at) + `matcher = ${tomlString(TOUCH_MATCHER)}` + toml.slice(at + line.length);
      changes.push(`update hooks.PreToolUse matcher → ${TOUCH_MATCHER}`);
    }
  }
  if (!blocks.length) return { toml, changes };
  return { toml: `${toml.trim() ? `${toml.replace(/\s*$/, "")}\n\n` : ""}${blocks.join("\n\n")}\n`, changes };
}

/** Marks the opencode plugin as sgx's, so a re-run refreshes only its own. */
export const OPENCODE_MARK = "// sgx: generated by `sgx init --opencode`";
const OPENCODE_MARKED = /^\/\/ sgx( v2)?: generated by/;
const PLUGIN_FILE = ".opencode/plugins/sgx-notes.js";
const LEGACY_PLUGIN_FILE = ".opencode/plugins/sgx-v2.js";

export function mergeOpencodeJson(config: Json, self: Self = selfCommand()): { config: Json; changes: string[] } {
  const out: Json = structuredClone(config ?? {});
  const changes: string[] = [];
  out.mcp ??= {};
  if (out.mcp[LEGACY_MCP_ID]) {
    delete out.mcp[LEGACY_MCP_ID];
    changes.push(`remove mcp.${LEGACY_MCP_ID}`);
  }
  if (!out.mcp[MCP_ID]) {
    out.mcp[MCP_ID] = { type: "local", command: [self.command, ...self.args, "mcp"], enabled: true, timeout: 30_000 };
    changes.push(`add mcp.${MCP_ID}`);
  }
  // The index rides in the instructions on every turn; the plugin adds a file's notes when it is read.
  const instructions: string[] = Array.isArray(out.instructions) ? out.instructions : [];
  if (!instructions.includes(NOTES_INDEX)) {
    out.instructions = [...instructions, NOTES_INDEX];
    changes.push(`add ${NOTES_INDEX} to instructions`);
  }
  return { config: out, changes };
}

/**
 * opencode runs hooks as in-process plugin functions, not shell commands, and a plugin cannot add
 * context to the model's turn. It can change what a tool returns, though: the plugin remembers the
 * file a read or edit names before it runs, then appends that file's notes to the tool's output, so
 * the model reads them beside the file.
 */
export function opencodeV2Plugin(self: Self = selfCommand()): string {
  return `${OPENCODE_MARK}; regenerate rather than edit.
// After a read, edit or write, the notes sgx keeps for that file are appended to what the tool
// returned, once per session (docs/v2/design.md, "Agent contract").
// opencode 2 runs plugins in Node, so this uses node:child_process rather than Bun's spawn.
import { spawnSync } from "node:child_process";

const SGX = ${JSON.stringify([self.command, ...self.args])};
const paths = new Map();

const notesFor = (sessionID, filePath, cwd) => {
  try {
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", source: "opencode-notes", session_id: sessionID, tool_name: "Read", tool_input: { file_path: filePath } });
    const p = spawnSync(SGX[0], [...SGX.slice(1), "hook"], { input: payload, cwd, encoding: "utf8", timeout: 10000 });
    const out = (p.stdout ?? "").trim();
    return out ? JSON.parse(out).hookSpecificOutput?.additionalContext ?? "" : "";
  } catch {
    return "";
  }
};

const SgxV2 = async ({ directory }) => ({
  "tool.execute.before": async (input, output) => {
    const file = output.args && (output.args.filePath ?? output.args.file_path ?? output.args.path);
    if (typeof file === "string" && /^(read|edit|write|patch|multiedit)$/i.test(input.tool)) paths.set(input.callID, file);
  },
  "tool.execute.after": async (input, output) => {
    const file = paths.get(input.callID);
    paths.delete(input.callID);
    if (!file || typeof output.output !== "string") return;
    const notes = notesFor(input.sessionID, file, directory);
    if (notes) output.output = \`\${output.output}\n\n<sgx-notes>\n\${notes}\n</sgx-notes>\`;
  },
});

// opencode 1 loads a callable default and runs its tool hooks.
export default SgxV2;
`;
}

/**
 * The same plugin for opencode 2, written against the published @opencode/plugin 2.2 types: a
 * default `{ id, setup }` (what `Plugin.define` returns) whose setup registers
 * `ctx.tool.hook("execute.after")` and appends the file's notes to the tool result's `content`.
 * No import, so the user's repository needs no dependency.
 */
export function opencodePlugin2(self: Self = selfCommand()): string {
  return `${OPENCODE_MARK}; regenerate rather than edit.
// After a read, edit, write or patch, the notes sgx keeps for that file are appended to what the
// tool returned, once per session (docs/v2/design.md, "Agent contract"). opencode 2 plugin API.
import { spawnSync } from "node:child_process";

const SGX = ${JSON.stringify([self.command, ...self.args])};
const TOOLS = /^(read|edit|write|multiedit|patch|apply_patch)$/i;
const PATCH_FILE = /\\*\\*\\* (?:Add|Update|Delete) File: ([^\\n]+)/g;

const notesFor = (sessionID, filePath, cwd) => {
  try {
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", source: "opencode-notes", session_id: sessionID, tool_name: "Read", tool_input: { file_path: filePath } });
    const p = spawnSync(SGX[0], [...SGX.slice(1), "hook"], { input: payload, cwd, encoding: "utf8", timeout: 10000 });
    const out = (p.stdout ?? "").trim();
    return out ? JSON.parse(out).hookSpecificOutput?.additionalContext ?? "" : "";
  } catch {
    return "";
  }
};

/** The files a tool call names: a path field, or the files a patch updates. */
const filesOf = (input) => {
  if (!input || typeof input !== "object") return [];
  const direct = input.filePath ?? input.file_path ?? input.path;
  if (typeof direct === "string") return [direct];
  const patch = [input.patchText, input.patch, input.input, input.command].find((v) => typeof v === "string");
  return patch ? [...patch.matchAll(PATCH_FILE)].map((m) => m[1].trim()) : [];
};

export default {
  id: "sgx-notes",
  async setup(ctx) {
    const cwd = ctx.location?.directory ?? process.cwd();
    await ctx.tool.hook("execute.after", (event) => {
      try {
        if (event.status !== "completed" || !TOOLS.test(event.tool)) return;
        const notes = filesOf(event.input).map((f) => notesFor(event.sessionID, f, cwd)).filter(Boolean).join("\\n");
        if (!notes) return;
        const block = \`\\n\\n<sgx-notes>\\n\${notes}\\n</sgx-notes>\`;
        const content = event.result.content;
        event.result = { ...event.result, content: typeof content === "string" || content === undefined ? \`\${content ?? ""}\${block}\` : [...content, { type: "text", text: block.trim() }] };
      } catch {
        // a hook never fails the agent's tool call
      }
    });
  },
};
`;
}

/**
 * Marks the `/sgx` command file as sgx's, so `init` refreshes only its own and `eject` removes only
 * its own. It's a YAML comment because Claude Code strips the frontmatter before the model reads the
 * command; an HTML comment in the body got echoed back to the user.
 */
export const COMMAND_MARK = "# sgx: generated by `sgx init`; regenerate rather than edit";
export const COMMAND_FILE = join(".claude", "commands", "sgx.md");

/** Claude Code's `/sgx`: runs `sgx status` through `!` and has Claude show what it printed. */
export function sgxCommand(self: Self = selfCommand()): string {
  const line = [self.command, ...self.args, "status"].map(shellQuote).join(" ");
  return `---
${COMMAND_MARK}
description: sgx commands, and whether sgx is on in this project
allowed-tools: Bash(${line}:*)
---
!\`${line}\`

Show the output above to the user exactly as printed, in a code block. Run nothing else.
`;
}

/** Where `init --codex` puts the `$sgx` skill, under the repository or the user's home. */
export const CODEX_SKILL_DIR = join(".agents", "skills", "sgx");

/**
 * Codex's `$sgx`, its counterpart to `/sgx`. Codex has no custom slash commands (custom prompts are
 * deprecated in favour of skills) and a skill can't inject a command's output, so the skill tells
 * Codex to run `sgx status` and show what it printed.
 */
export function codexSkill(self: Self = selfCommand()): string {
  const line = [self.command, ...self.args, "status"].map(shellQuote).join(" ");
  return `---
${COMMAND_MARK}
name: sgx
description: Show sgx's commands and whether sgx is on in this project. Use when the user types $sgx.
---
Run \`${line}\` in the current working directory, then show its output to the user exactly as printed, in a code block. Run nothing else and add no summary.
`;
}

/** Explicit only, like Claude Code's command: Codex doesn't pick the skill up from the prompt. */
export const CODEX_SKILL_POLICY = `${COMMAND_MARK}\npolicy:\n  allow_implicit_invocation: false\n`;

/** Write or refresh one of sgx's files; a file of the same name that isn't sgx's is left alone. */
function writeOwned(path: string, label: string, want: string, what: string, write: (path: string, text: string) => void): InitResult {
  const current = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (current !== null && !current.includes(COMMAND_MARK)) return { file: label, changes: [], note: `${label}: not sgx's, left alone` };
  if (current === want) return { file: label, changes: [] };
  write(path, want);
  return { file: label, changes: [`${current === null ? "add" : "update"} ${what}`] };
}

function removeOwned(path: string, label: string, what: string, dryRun?: boolean): InitResult[] {
  if (!existsSync(path) || !readFileSync(path, "utf8").includes(COMMAND_MARK)) return [];
  if (!dryRun) unlinkSync(path);
  return [{ file: label, changes: [what] }];
}

const writeCommand = (path: string, label: string, self: Self, write: (path: string, text: string) => void): InitResult => writeOwned(path, label, sgxCommand(self), "/sgx", write);
const removeCommand = (path: string, label: string, dryRun?: boolean): InitResult[] => removeOwned(path, label, "/sgx", dryRun);

/** `$sgx`'s SKILL.md and agents/openai.yaml under `base` (a repository or the user's home). */
function writeCodexSkill(base: string, label: (rel: string) => string, self: Self, write: (path: string, text: string) => void): InitResult[] {
  const skill = join(CODEX_SKILL_DIR, "SKILL.md");
  const policy = join(CODEX_SKILL_DIR, "agents", "openai.yaml");
  return [writeOwned(join(base, skill), label(skill), codexSkill(self), "$sgx", write), writeOwned(join(base, policy), label(policy), CODEX_SKILL_POLICY, "$sgx policy", write)];
}

function removeCodexSkill(base: string, label: (rel: string) => string, dryRun?: boolean): InitResult[] {
  const skill = join(CODEX_SKILL_DIR, "SKILL.md");
  const policy = join(CODEX_SKILL_DIR, "agents", "openai.yaml");
  const results = [...removeOwned(join(base, skill), label(skill), "$sgx", dryRun), ...removeOwned(join(base, policy), label(policy), "$sgx policy", dryRun)];
  // The directories go too when nothing else is left in them.
  if (!dryRun) for (const dir of [join(base, CODEX_SKILL_DIR, "agents"), join(base, CODEX_SKILL_DIR)]) if (existsSync(dir) && !readdirSync(dir).length) rmdirSync(dir);
  return results;
}

/** Events whose sgx hook sits in a Codex `hooks.json`. */
function codexJsonHooks(path: string): string[] {
  const hooks = readJson(path).hooks;
  if (!hooks || typeof hooks !== "object") return [];
  return Object.entries(hooks as Record<string, Json[]>)
    .filter(([, list]) => Array.isArray(list) && list.some((entry) => Array.isArray(entry?.hooks) && entry.hooks.some(isSgxHook)))
    .map(([event]) => event);
}

export function mergeAgentsMd(text: string, notes: Note[] = []): { text: string; changes: string[] } {
  if (text.includes(AGENTS_START)) return { text, changes: [] };
  return { text: `${text.trim() ? `${text.replace(/\s*$/, "")}\n\n` : ""}${agentsBlock(notes)}\n`, changes: ["add the sgx block with the notes index"] };
}

export interface InitResult {
  file: string;
  changes: string[];
  note?: string;
}

/** The installed opencode's major version, or 0 when it isn't installed or says something else. */
export function opencodeMajor(): number {
  try {
    const out = Bun.spawnSync(["opencode", "--version"], { stdout: "pipe", stderr: "ignore" }).stdout.toString();
    return Number(/(\d+)\.\d+/.exec(out)?.[1] ?? 0);
  } catch {
    return 0;
  }
}

const readJson = (path: string): Json => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8") || "{}") : {});

export async function initV2(root: string, opts: { claude?: boolean; codex?: boolean; opencode?: boolean; opencodeMajor?: number; dryRun?: boolean; self?: Self } = {}): Promise<InitResult[]> {
  const self = opts.self ?? selfCommand();
  const results: InitResult[] = [];
  const write = (path: string, text: string) => {
    if (opts.dryRun) return;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  if (opts.claude ?? true) {
    const settingsPath = join(root, ".claude", "settings.json");
    const mcpPath = join(root, ".mcp.json");
    await assertWithinRepo(root, [dirname(settingsPath), settingsPath, mcpPath]);
    const s = mergeClaudeSettings(readJson(settingsPath), self);
    if (s.changes.length) write(settingsPath, `${JSON.stringify(s.settings, null, 2)}\n`);
    results.push({ file: ".claude/settings.json", changes: s.changes });
    const m = mergeMcpJson(readJson(mcpPath), self);
    if (m.changes.length) write(mcpPath, `${JSON.stringify(m.mcp, null, 2)}\n`);
    results.push({ file: ".mcp.json", changes: m.changes });
    const commandPath = join(root, COMMAND_FILE);
    await assertWithinRepo(root, [dirname(dirname(commandPath)), dirname(commandPath), commandPath]);
    results.push(writeCommand(commandPath, COMMAND_FILE, self, write));
  }
  if (opts.codex) {
    const path = join(root, ".codex", "config.toml");
    await assertWithinRepo(root, [dirname(path), path]);
    const c = mergeCodexToml(existsSync(path) ? readFileSync(path, "utf8") : "", self, codexJsonHooks(join(root, ".codex", "hooks.json")));
    if (c.changes.length) write(path, c.toml);
    await assertWithinRepo(root, [join(root, ".agents"), join(root, ".agents", "skills"), join(root, CODEX_SKILL_DIR), join(root, CODEX_SKILL_DIR, "agents")]);
    results.push(...writeCodexSkill(root, (rel) => rel, self, write));
    // Codex ignores a project's .codex/config.toml until the project is trusted.
    results.push({ file: ".codex/config.toml", changes: c.changes, ...(c.changes.length ? { note: `${opts.dryRun ? "would " : ""}${c.changes.join("; ")}. Codex reads it only once this repository is trusted (open it in Codex once and trust it, or add it under [projects] in ~/.codex/config.toml), and runs a new or changed hook only after you trust it in /hooks` } : {}) });
  }
  if (opts.opencode) {
    const configPath = join(root, "opencode.json");
    const pluginPath = join(root, PLUGIN_FILE);
    const agentsPath = join(root, "AGENTS.md");
    await assertWithinRepo(root, [configPath, dirname(pluginPath), pluginPath, agentsPath]);
    const c = mergeOpencodeJson(readJson(configPath), self);
    if (c.changes.length) write(configPath, `${JSON.stringify(c.config, null, 2)}\n`);
    results.push({ file: "opencode.json", changes: c.changes });
    if (!opts.dryRun) writeNotesIndex(root);
    // opencode 2 loads `{ id, setup }` and its tool hooks live on ctx.tool; opencode 1 calls a function.
    const major = opts.opencodeMajor ?? opencodeMajor();
    const plugin = major >= 2 ? opencodePlugin2(self) : opencodeV2Plugin(self);
    const current = existsSync(pluginPath) ? readFileSync(pluginPath, "utf8") : null;
    if (current !== null && !OPENCODE_MARKED.test(current)) results.push({ file: PLUGIN_FILE, changes: [] });
    else {
      if (current !== plugin) write(pluginPath, plugin);
      results.push({ file: PLUGIN_FILE, changes: current === plugin ? [] : ["add the plugin that appends notes to read, edit and write results"] });
    }
    const a = mergeAgentsMd(existsSync(agentsPath) ? readFileSync(agentsPath, "utf8") : "", readNotes(root));
    if (a.changes.length) write(agentsPath, a.text);
    results.push({ file: "AGENTS.md", changes: a.changes });
  }
  if (!opts.dryRun) {
    allowInSgxGitignore(root, "notes");
    allowInSgxGitignore(root, "reviews");
  }
  return results;
}

/** Codex TOML without sgx's MCP server and hook blocks, and how many blocks went. */
function stripCodexToml(toml: string): { toml: string; removed: number } {
  // Blocks are separated by blank lines as mergeCodexToml writes them; a hook table and its
  // `.hooks` sub-table go together.
  const blocks = toml.split(/\n{2,}/);
  const kept: string[] = [];
  let dropNext = false;
  let removed = 0;
  for (const [at, block] of blocks.entries()) {
    if (dropNext) {
      dropNext = false;
      if (CODEX_ANY_HOOK.test(block)) {
        removed++;
        continue;
      }
    }
    if (new RegExp(`^\\s*\\[mcp_servers\\.(?:${MCP_ID}|${LEGACY_MCP_ID.replace("-", "\\-")})\\]`).test(block)) {
      removed++;
      continue;
    }
    // A matcher-only table: drop it when the sub-table after it is ours.
    if (/^\s*\[\[hooks\.\w+\]\]/.test(block) && !/\.hooks\]\]/.test(block.split("\n")[0]!) && !/command/.test(block) && CODEX_ANY_HOOK.test(blocks[at + 1] ?? "")) {
      dropNext = true;
      continue;
    }
    kept.push(block);
  }
  return { toml: `${kept.join("\n\n").replace(/\s*$/, "")}\n`, removed };
}

function ejectClaudeHooks(path: string, label: string, write: (path: string, text: string) => void): InitResult {
  const settings = readJson(path);
  const changes: string[] = [];
  for (const [event, list] of Object.entries((settings.hooks ?? {}) as Record<string, Json[]>)) {
    if (!Array.isArray(list)) continue;
    const kept = list
      .map((entry) => (Array.isArray(entry?.hooks) ? { ...entry, hooks: entry.hooks.filter((h: Json) => !isSgxHook(h)) } : entry))
      .filter((entry) => !Array.isArray(entry?.hooks) || entry.hooks.length > 0);
    if (kept.length !== list.length || kept.some((e, i) => e.hooks?.length !== list[i]?.hooks?.length)) changes.push(`hooks.${event}`);
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (changes.length) write(path, `${JSON.stringify(settings, null, 2)}\n`);
  return { file: label, changes };
}

/** Where Claude Code and Codex keep a user's configuration. */
export interface UserDirs {
  /** `~/.claude`, or `$CLAUDE_CONFIG_DIR`. */
  claude: string;
  /** The file Claude Code keeps user-scope MCP servers in: `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json`. */
  claudeJson: string;
  /** `~/.codex`, or `$CODEX_HOME`. */
  codex: string;
  /** Home, where Codex reads user skills from `.agents/skills`. */
  home: string;
}

export function userDirs(home = homedir(), env: Record<string, string | undefined> = process.env): UserDirs {
  return {
    claude: env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
    claudeJson: env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(home, ".claude.json"),
    codex: env.CODEX_HOME || join(home, ".codex"),
    home,
  };
}

/** Runs `claude mcp …`; returns the exit code, or null when `claude` isn't on PATH. */
export type ClaudeCli = (args: string[]) => number | null;
const claudeCli: ClaudeCli = (args) => {
  if (!Bun.which("claude")) return null;
  return Bun.spawnSync(["claude", ...args], { stdout: "ignore", stderr: "ignore" }).exitCode;
};

/** The global wiring names `sgx` when it is on PATH: these files stay on this machine, and the short form survives a moved checkout. */
const globalSelf = (): Self => (Bun.which("sgx") ? { command: "sgx", args: [] } : selfCommand());

/**
 * `sgx init --global`: hooks and `/sgx` in the user's Claude Code settings, the MCP server at user
 * scope through `claude mcp add` (Claude Code owns `~/.claude.json`), and with `codex` the MCP
 * server and hooks in `~/.codex/config.toml` (hooks already in `~/.codex/hooks.json` count) and
 * `$sgx` in `~/.agents/skills`. The enabled list then decides which repositories sgx runs in.
 */
export async function initGlobal(opts: { codex?: boolean; dryRun?: boolean; self?: Self; dirs?: UserDirs; claude?: ClaudeCli } = {}): Promise<InitResult[]> {
  const self = opts.self ?? globalSelf();
  const dirs = opts.dirs ?? userDirs();
  const run = opts.claude ?? claudeCli;
  const results: InitResult[] = [];
  const write = (path: string, text: string) => {
    if (opts.dryRun) return;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const settingsPath = join(dirs.claude, "settings.json");
  const s = mergeClaudeSettings(readJson(settingsPath), self);
  if (s.changes.length) write(settingsPath, `${JSON.stringify(s.settings, null, 2)}\n`);
  results.push({ file: settingsPath, changes: s.changes });
  results.push(writeCommand(join(dirs.claude, "commands", "sgx.md"), join(dirs.claude, "commands", "sgx.md"), self, write));
  const mcpLine = [self.command, ...self.args, "mcp"];
  if (readJson(dirs.claudeJson).mcpServers?.[MCP_ID]) results.push({ file: dirs.claudeJson, changes: [] });
  else {
    const add = ["mcp", "add", "-s", "user", MCP_ID, "--", ...mcpLine];
    const code = opts.dryRun ? 0 : run(add);
    if (code === 0) results.push({ file: dirs.claudeJson, changes: [`add mcpServers.${MCP_ID} (claude ${add.map(shellQuote).join(" ")})`] });
    else results.push({ file: dirs.claudeJson, changes: [], note: `${code === null ? "claude isn't on PATH" : "claude mcp add failed"}; run claude ${add.map(shellQuote).join(" ")}` });
  }
  if (opts.codex) {
    const path = join(dirs.codex, "config.toml");
    const c = mergeCodexToml(existsSync(path) ? readFileSync(path, "utf8") : "", self, codexJsonHooks(join(dirs.codex, "hooks.json")));
    if (c.changes.length) write(path, c.toml);
    results.push({ file: path, changes: c.changes });
    results.push(...writeCodexSkill(dirs.home, (rel) => join(dirs.home, rel), self, write));
  }
  return results;
}

/** `sgx eject --global`: remove what {@link initGlobal} added, and sgx hooks of older releases. */
export async function ejectGlobal(opts: { dryRun?: boolean; dirs?: UserDirs; claude?: ClaudeCli } = {}): Promise<InitResult[]> {
  const dirs = opts.dirs ?? userDirs();
  const run = opts.claude ?? claudeCli;
  const write = (path: string, text: string) => {
    if (!opts.dryRun) writeFileSync(path, text);
  };
  const results: InitResult[] = [];
  const settingsPath = join(dirs.claude, "settings.json");
  if (existsSync(settingsPath)) results.push(ejectClaudeHooks(settingsPath, settingsPath, write));
  const commandPath = join(dirs.claude, "commands", "sgx.md");
  results.push(...removeCommand(commandPath, commandPath, opts.dryRun));
  if (readJson(dirs.claudeJson).mcpServers?.[MCP_ID]) {
    const remove = ["mcp", "remove", "-s", "user", MCP_ID];
    const code = opts.dryRun ? 0 : run(remove);
    results.push(code === 0 ? { file: dirs.claudeJson, changes: [`mcpServers.${MCP_ID}`] } : { file: dirs.claudeJson, changes: [], note: `run claude ${remove.join(" ")}` });
  }
  const tomlPath = join(dirs.codex, "config.toml");
  if (existsSync(tomlPath)) {
    const before = readFileSync(tomlPath, "utf8");
    const after = stripCodexToml(before);
    if (after.removed) write(tomlPath, after.toml);
    results.push({ file: tomlPath, changes: after.removed ? [`${after.removed} sgx blocks`] : [] });
  }
  const hooksPath = join(dirs.codex, "hooks.json");
  if (existsSync(hooksPath)) results.push(ejectClaudeHooks(hooksPath, hooksPath, write));
  results.push(...removeCodexSkill(dirs.home, (rel) => join(dirs.home, rel), opts.dryRun));
  return results;
}

/** Remove sgx's own wiring, v1's and the side-by-side release's included, and nothing else. Files left empty are kept, emptied. */
export async function ejectV2(root: string, opts: { dryRun?: boolean } = {}): Promise<InitResult[]> {
  const results: InitResult[] = [];
  const write = (path: string, text: string) => {
    if (!opts.dryRun) writeFileSync(path, text);
  };
  const settingsPath = join(root, ".claude", "settings.json");
  if (existsSync(settingsPath)) results.push(ejectClaudeHooks(settingsPath, ".claude/settings.json", write));
  for (const [file, key] of [[".mcp.json", "mcpServers"], ["opencode.json", "mcp"]] as const) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    const json = readJson(path);
    const changes: string[] = [];
    for (const id of [MCP_ID, LEGACY_MCP_ID]) {
      if (!json[key]?.[id]) continue;
      delete json[key][id];
      changes.push(`${key}.${id}`);
    }
    if (Array.isArray(json.instructions) && json.instructions.includes(NOTES_INDEX)) {
      json.instructions = json.instructions.filter((i: string) => i !== NOTES_INDEX);
      if (!json.instructions.length) delete json.instructions;
      changes.push(`instructions -= ${NOTES_INDEX}`);
    }
    if (changes.length) write(path, `${JSON.stringify(json, null, 2)}\n`);
    results.push({ file, changes });
  }
  const tomlPath = join(root, ".codex", "config.toml");
  if (existsSync(tomlPath)) {
    const { toml, removed } = stripCodexToml(readFileSync(tomlPath, "utf8"));
    if (removed) write(tomlPath, toml);
    results.push({ file: ".codex/config.toml", changes: removed ? [`${removed} sgx blocks`] : [] });
  }
  results.push(...removeCommand(join(root, COMMAND_FILE), COMMAND_FILE, opts.dryRun));
  results.push(...removeCodexSkill(root, (rel) => rel, opts.dryRun));
  for (const file of [PLUGIN_FILE, LEGACY_PLUGIN_FILE]) {
    const pluginPath = join(root, file);
    if (!existsSync(pluginPath) || !OPENCODE_MARKED.test(readFileSync(pluginPath, "utf8"))) continue;
    if (!opts.dryRun) unlinkSync(pluginPath);
    results.push({ file, changes: ["removed"] });
  }
  const agentsPath = join(root, "AGENTS.md");
  if (existsSync(agentsPath)) {
    const text = readFileSync(agentsPath, "utf8");
    const a = text.indexOf(AGENTS_START);
    const b = text.indexOf(AGENTS_END);
    if (a >= 0 && b > a) {
      write(agentsPath, `${text.slice(0, a).replace(/\s*$/, "")}${text.slice(b + AGENTS_END.length).replace(/^\s*/, "\n") || "\n"}`.replace(/^\n+/, ""));
      results.push({ file: "AGENTS.md", changes: ["sgx block"] });
    }
  }
  return results;
}
