/**
 * Which agent made a call (docs/usage-breakdown.md). The MCP surface is told by `clientInfo`; the
 * CLI has to read the environment, because an agent running `sgx check` is just a child process.
 *
 * Every signal here is a variable the agent sets for itself. Nothing identifying is read: the
 * result is a short slug, never a path, a username or a machine name.
 */
export interface AgentId {
  name: string;
  version: string;
}

const SHELL: AgentId = { name: "shell", version: "" };

/** Lowercased, punctuation folded to `-`: `Claude Code` and `claude-code` are one agent. */
export function normalizeAgent(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

/** Environment variables that name an agent, in the order they are trusted. */
const SIGNALS: { name: string; keys: string[]; version?: string }[] = [
  { name: "claude-code", keys: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"], version: "CLAUDE_CODE_VERSION" },
  { name: "codex", keys: ["CODEX_SANDBOX", "CODEX_HOME", "CODEX_SESSION_ID"] },
  { name: "fx", keys: ["FX_SESSION", "FX_HOME", "FX_WORKSPACE"] },
  // OPENCODE_CONFIG_DIR is deliberately absent: wrappers that embed opencode set it for their own ends.
  { name: "opencode", keys: ["OPENCODE", "OPENCODE_PID"] },
  { name: "cursor", keys: ["CURSOR_TRACE_ID", "CURSOR_SESSION_ID"] },
  { name: "aider", keys: ["AIDER_MODEL", "AIDER_CHAT_HISTORY_FILE"] },
  { name: "gemini-cli", keys: ["GEMINI_CLI", "GEMINI_SESSION_ID"] },
];

/**
 * The agent behind a CLI run. `SGX_CLIENT` overrides everything, so an agent sgx has never heard
 * of can name itself; with no signal at all the run is a person at a shell.
 */
export function detectAgent(env: Record<string, string | undefined> = process.env): AgentId {
  const explicit = env.SGX_CLIENT?.trim();
  if (explicit) return { name: normalizeAgent(explicit), version: env.SGX_CLIENT_VERSION?.trim() ?? "" };
  for (const s of SIGNALS) {
    if (!s.keys.some((k) => (env[k] ?? "") !== "")) continue;
    return { name: s.name, version: (s.version ? env[s.version] : "")?.trim() ?? "" };
  }
  return SHELL;
}
