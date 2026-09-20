/**
 * What the MCP client puts in the agent's system prompt when it connects (`initialize.instructions`).
 * Without it an agent falls back to grep and whole-file reads, because those are what it always has;
 * the tools alone do not change the default. Paid once per session, so it routes rather than explains:
 * one line per tool, naming the habit it replaces. The one-line form is what the SessionStart hook
 * prepends, for clients that ignore server instructions.
 */
export const ROUTING_LINE =
  "sgx indexes this repo — prefer its MCP tools (where, find, outline, show, context, impact) over grep, find and whole-file reads.";

export const INSTRUCTIONS = `${ROUTING_LINE}

- \`where <question>\` / \`find <name>\`: locate code — instead of grep.
- \`outline <path>\`: file or directory skeleton — instead of reading a file to see what is in it.
- \`show <handles>\`: exact source of a symbol — instead of reading the file around it.
- \`context <task>\`: everything a task touches, packed to a token budget — instead of exploring file by file.
- \`impact <handles>\`: callers and blast radius — before editing a shared symbol.
- \`check\`: contract drift against HEAD — after editing.

Read a whole file when a tool has sent you there and you need what it elided. Handles (\`@a1b2c\`) are stable ids: pass them back instead of re-searching.`;
