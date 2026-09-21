/**
 * `sgx init --codex`: the same wiring as `--claude`, against Codex's project-scoped configuration.
 *
 * Codex reads `.codex/config.toml` from the project root (after `~/.codex/config.toml`, which sgx
 * never touches) and supports the same lifecycle hooks, with the same stdin JSON and the same
 * `hookSpecificOutput.additionalContext` on stdout — so `sgx hook session-start` and
 * `sgx hook post-edit` serve both agents unchanged. Only three things differ: the file is TOML, MCP
 * servers live under `[mcp_servers.<id>]` rather than `mcpServers`, and the edit tool is called
 * `apply_patch`, so the PostToolUse matcher has to name it alongside Claude's `Edit|Write|MultiEdit`.
 *
 * TOML is written, not parsed: merging means appending the blocks that are missing, so a file with
 * comments, ordering or formatting of its own keeps all of it. The cost is that detection is
 * textual, which is why it looks for the table headers rather than for values.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertWithinRepo, selfCommand, SYNC_ARGS } from "./init.ts";
import { resetLine, stripCodex } from "./reset.ts";

/** The MCP server id and the hook events sgx installs, in the order they are appended. */
export const CODEX_SERVER = "sgx";
/** Codex's own edit tool plus Claude's names, so one repository can be opened by either agent. */
export const CODEX_EDIT_MATCHER = "apply_patch|Edit|Write|MultiEdit";
/** Codex's shell tool under the names it has used, plus Claude's, for the guard. */
export const CODEX_GUARD_MATCHER = "shell|exec_command|local_shell|Bash|Grep|Glob|Read";

const tomlString = (s: string): string => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
const tomlArray = (xs: string[]): string => `[${xs.map(tomlString).join(", ")}]`;

/** A table header, allowing for whitespace and `[[double]]` forms, anywhere in the file. */
const hasTable = (toml: string, header: string): boolean => new RegExp(`^\\s*\\[{1,2}\\s*${header.replaceAll(".", "\\.")}\\s*\\]{1,2}`, "m").test(toml);

/** Whether a hook running `sgx hook <sub>` is already configured, however it was written. */
const hasHook = (toml: string, sub: string): boolean => new RegExp(`hook ${sub}\\b`).test(toml) && /sgx|cli\.ts/.test(toml);

export interface CodexBlocks {
  toml: string;
  changes: string[];
}

/**
 * The blocks missing from `toml`, and what they add. Existing sgx entries are left exactly as they
 * are, so running this twice changes nothing the second time.
 */
export function mergeCodex(toml: string, self = selfCommand(), opts: { syncSources?: boolean; gitOnly?: boolean } = {}): CodexBlocks {
  const run = (...extra: string[]) => [self.command, ...self.args, ...extra];
  /** A hook invocation, carrying `--git-only` when the wiring is global (see `initGlobal`). */
  const hook = (sub: string) => run("hook", sub, ...(opts.gitOnly ? ["--git-only"] : []));
  const blocks: string[] = [];
  const changes: string[] = [];

  if (!hasTable(toml, `mcp_servers.${CODEX_SERVER}`)) {
    const args = [...self.args, "mcp"];
    blocks.push([`[mcp_servers.${CODEX_SERVER}]`, `command = ${tomlString(self.command)}`, `args = ${tomlArray(args)}`, "startup_timeout_sec = 30"].join("\n"));
    changes.push(`added mcp_servers.${CODEX_SERVER} → ${run("mcp").join(" ")}`);
  }

  if (!hasHook(toml, "session-start")) {
    blocks.push(
      ["[[hooks.SessionStart]]", 'matcher = "startup|resume"', "", "[[hooks.SessionStart.hooks]]", 'type = "command"', `command = ${tomlString(hook("session-start").join(" "))}`, 'statusMessage = "sgx repo map"'].join("\n"),
    );
    changes.push(`added hooks.SessionStart → ${hook("session-start").join(" ")}`);
  }

  if (!hasHook(toml, "post-edit")) {
    blocks.push(
      ["[[hooks.PostToolUse]]", `matcher = ${tomlString(CODEX_EDIT_MATCHER)}`, "", "[[hooks.PostToolUse.hooks]]", 'type = "command"', `command = ${tomlString(hook("post-edit").join(" "))}`, 'statusMessage = "sgx check"'].join("\n"),
    );
    changes.push(`added hooks.PostToolUse (${CODEX_EDIT_MATCHER}) → ${hook("post-edit").join(" ")}`);
  }

  if (!hasHook(toml, "pre-tool")) {
    blocks.push(
      ["[[hooks.PreToolUse]]", `matcher = ${tomlString(CODEX_GUARD_MATCHER)}`, "", "[[hooks.PreToolUse.hooks]]", 'type = "command"', `command = ${tomlString(hook("pre-tool").join(" "))}`, 'statusMessage = "sgx guard"'].join("\n"),
    );
    changes.push(`added hooks.PreToolUse (${CODEX_GUARD_MATCHER}) → ${hook("pre-tool").join(" ")}`);
  }

  if (!hasHook(toml, "post-tool")) {
    blocks.push(
      ["[[hooks.PostToolUse]]", 'matcher = "mcp__sgx__.*"', "", "[[hooks.PostToolUse.hooks]]", 'type = "command"', `command = ${tomlString(hook("post-tool").join(" "))}`, 'statusMessage = "sgx trace"'].join("\n"),
    );
    changes.push(`added hooks.PostToolUse (mcp__sgx__.*) → ${hook("post-tool").join(" ")}`);
  }

  // Opt-in, and the only wiring here that reaches the network (see `SYNC_ARGS`).
  if (opts.syncSources && !/source sync --stale/.test(toml)) {
    blocks.push(
      ["[[hooks.SessionStart]]", 'matcher = "startup|resume"', "", "[[hooks.SessionStart.hooks]]", 'type = "command"', `command = ${tomlString(run(...SYNC_ARGS).join(" "))}`, 'statusMessage = "sgx sources"'].join("\n"),
    );
    changes.push(`added hooks.SessionStart → ${run(...SYNC_ARGS).join(" ")}`);
  }

  if (blocks.length === 0) return { toml, changes };
  const head = toml.trim() === "" ? "# sgx — a live code knowledge graph. https://github.com/TimMikeladze/sgx\n" : `${toml.replace(/\s*$/, "")}\n\n`;
  return { toml: `${head}${blocks.join("\n\n")}\n`, changes };
}

export interface CodexInitResult {
  file: string;
  changes: string[];
}

/** Merge sgx into the repo's `.codex/config.toml`; never overwrites, never leaves the repo. */
export async function initCodex(root: string, opts: { syncSources?: boolean; reset?: boolean } = {}): Promise<CodexInitResult[]> {
  const configPath = join(root, ".codex", "config.toml");
  // Validate the destination, including existing parents and dangling links, before any write.
  await assertWithinRepo(root, [dirname(configPath), configPath]);
  const current = existsSync(configPath) ? await readFile(configPath, "utf8") : "";
  const stripped = opts.reset ? stripCodex(current) : { toml: current, removed: 0 };
  const merged = mergeCodex(stripped.toml, selfCommand(), opts);
  const changes = [...resetLine(stripped.removed), ...merged.changes];
  if (changes.length > 0) {
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, merged.toml);
  }
  return [{ file: ".codex/config.toml", changes }];
}
