/**
 * `sgx init --fx`: wiring for fx (https://fx.sh, `vercel-labs/fx`), the native coding agent.
 *
 * fx reads the repository's own `.mcp.json` — the same file `--claude` writes, under the same
 * `mcpServers` key, which fx accepts as an alias of its canonical `mcp` map — so the tools need no
 * second installer. Two things about fx are different enough to change the shape of the install:
 *
 * 1. fx has no command hooks. Its lifecycle hooks (`PreToolUse`, `Stop`, `PostTurnEnd`,
 *    `AttentionRequired`) are in-process handlers registered through libfx, not commands named in a
 *    config file, so `sgx hook session-start` and `sgx hook post-edit` have nowhere to go. What
 *    those hooks do automatically becomes a line in `AGENTS.md` — fx's project instructions —
 *    asking the agent to run `sgx map` and `sgx check --file` itself. Weaker, and said plainly.
 * 2. A workspace `.mcp.json` server starts pending, so it does not connect until it is trusted once
 *    (`fx mcp trust`, `/mcp` inside fx, or `enabledMcpjsonServers` in `~/.fx/settings.json`). sgx
 *    never writes outside the repo, so `init --fx` returns that as a note rather than doing it.
 *    Project `.mcp.json` arrived in fx 0.0.7; older builds read only `~/.fx/mcp.json`.
 *
 * `AGENTS.md` is merged the way Codex's TOML is: appended, never reformatted, and detected by its
 * markers, so a block someone has edited by hand keeps every word of it. The block is shared with
 * `--opencode` (opencode.ts), whose agent reads the same file natively and has the same missing
 * hook.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ROUTING_LINE } from "../mcp/instructions.ts";
import { assertWithinRepo, mergeMcp, readJson, selfCommand, agentCommand, SYNC_ARGS, writeJson } from "./init.ts";
import { SHIM_DIR, SHIM_VERBS, shimLaunch, writeShims } from "./shims.ts";
import { resetLine, stripAgentsBlock, stripServer } from "./reset.ts";

/** Markers around the block sgx owns; everything else in `AGENTS.md` is the repository's. */
export const FX_START = "<!-- sgx:start -->";
export const FX_END = "<!-- sgx:end -->";

const shellQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/** What fx must be approved for before the server connects at all. */
export const FX_APPROVAL_NOTE = "fx (0.0.7+) leaves workspace .mcp.json servers untrusted — approve sgx once with `fx mcp trust`, or /mcp inside fx";

/**
 * The block for `AGENTS.md`: the routing line the MCP server would send on connect, plus the two
 * commands that stand in for the hooks fx and opencode cannot run. The block names no agent's
 * setup beyond that, because every agent that reads `AGENTS.md` — fx, opencode, Codex — is being
 * told the same two commands.
 */
export function agentsBlock(self = selfCommand(), opts: { syncSources?: boolean } = {}): string {
  const run = (...extra: string[]) => [self.command, ...self.args, ...extra].map(shellQuote).join(" ");
  return [
    FX_START,
    "## sgx",
    "",
    ROUTING_LINE,
    "If your client lists sgx's tools as deferred, load them before your first search.",
    "",
    `Before you grep, find, ls, cat or sed code in this repository, ask sgx instead — through its tools, or through the shell: \`${run("find")} <name>\`, \`${run("search")} <text>\`, \`${run("outline")} <path>\`, \`${run("show")} <handle>\`, and change code with \`${run("edit")} <handle> --old <text> --new <text>\` (\`old\` unique within that symbol; \`--body -\` replaces all of it from stdin) instead of a heredoc. Under opencode a plugin enforces this; under fx it is this line.`,
    "",
    "fx and opencode have no command hooks, so two things sgx does by itself under other agents are shell calls here:",
    `run \`${run("map")}\` when a session starts, for the repo map, and \`${run("check", "--file")} <path>\` after editing a file.`,
    "",
    `The user follows a project mind map beside you. Keep it current with the \`mindmap\` tool (or \`${run("mindmap")}\`): topics anchored to the symbols and files they cover, design choices as decisions with options, suggestions as ideas, problems as risks, work as tasks. At the start of a task run \`${run("mindmap", "needs")}\` and read \`mindmap_inbox\` for answers the user sent from the map page. Topics marked frozen or ask-first are not yours to edit without approval.`,
    ...(opts.syncSources
      ? ["", `This repository tracks remote sources: run \`${run(...SYNC_ARGS)}\` at the start of a session too. It fetches only what is past its refresh interval, gives up after ten seconds, and prints nothing when there is nothing to say.`]
      : []),
    FX_END,
  ].join("\n");
}

export interface AgentsMerge {
  text: string;
  changes: string[];
}

/** Append the sgx block to `AGENTS.md` text. A file that already has the block is returned as it is. */
export function mergeAgents(text: string, self = selfCommand(), opts: { syncSources?: boolean } = {}): AgentsMerge {
  if (text.includes(FX_START) || /\bsgx (map|check|hook)\b/.test(text)) return { text, changes: [] };
  const head = text.trim() === "" ? "" : `${text.replace(/\s*$/, "")}\n\n`;
  return {
    text: `${head}${agentsBlock(self, opts)}\n`,
    changes: ["added the sgx block (repo map and check, which fx and opencode have no hook for)"],
  };
}

export interface FxInitResult {
  file: string;
  changes: string[];
}

export interface FxInit {
  files: FxInitResult[];
  note: string;
}

/** Merge sgx into the repo's `.mcp.json` and `AGENTS.md`; never overwrites, never leaves the repo. */
export async function initFx(root: string, opts: { syncSources?: boolean; reset?: boolean } = {}): Promise<FxInit> {
  const mcpPath = join(root, ".mcp.json");
  const agentsPath = join(root, "AGENTS.md");
  // Validate both destinations, including dangling links, before any write.
  await assertWithinRepo(root, [mcpPath, agentsPath]);
  // Parse both before writing either, so a bad file aborts with nothing changed.
  const mcp = await readJson(mcpPath, ".mcp.json");
  const current = existsSync(agentsPath) ? await readFile(agentsPath, "utf8") : "";
  // `--reset`: sgx's server and block go first, so the merge writes them fresh.
  const block = opts.reset ? stripAgentsBlock(current) : { text: current, removed: 0 };
  const mcpChanges = [...resetLine(opts.reset ? stripServer(mcp) : 0), ...mergeMcp(mcp)];
  const merged = mergeAgents(block.text, agentCommand(), opts);
  merged.changes.unshift(...resetLine(block.removed));
  if (mcpChanges.length > 0) await writeJson(mcpPath, mcp);
  if (merged.changes.length > 0) await writeFile(agentsPath, merged.text);
  // fx runs no hooks, so the guard reaches it only through the PATH shims (docs/guard.md).
  const shims = writeShims(root);
  return {
    files: [
      { file: ".mcp.json", changes: mcpChanges },
      { file: "AGENTS.md", changes: merged.changes },
      { file: SHIM_DIR, changes: [`wrote ${SHIM_VERBS.join(" ")} (they guard only under SGX_AGENT=1)`] },
    ],
    note: `${FX_APPROVAL_NOTE}\nnote: for the guard under fx, launch it behind the shims (${shims}): ${shimLaunch(root, "fx")}`,
  };
}
