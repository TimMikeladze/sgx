/**
 * What the MCP client puts in the agent's system prompt when it connects (`initialize.instructions`).
 * Without it an agent falls back to grep and whole-file reads, because those are what it always has;
 * the tools alone do not change the default. Paid once per session, so it routes rather than explains:
 * one line per tool, naming the habit it replaces. The one-line form is what the SessionStart hook
 * prepends, for clients that ignore server instructions.
 *
 * The last paragraph is load-bearing (docs/routing.md): an agent defects permanently the first time
 * a tool dead-ends on it, so the promise that none of them do is worth the tokens it costs.
 */
export const ROUTING_LINE =
  "sgx indexes this repo — prefer its MCP tools (where, find, search, outline, show, edit, context, impact, hunt, status) over grep, find, ls and whole-file reads.";

/**
 * The tools an agent needs before its first search, so the server asks a deferring client to load
 * them at session start (`_meta["anthropic/alwaysLoad"]`). The rest stay deferred, named in the
 * client's tool list and loaded on first use: each one loaded up front is schema paid for in every
 * session, and a short task never touches them.
 */
export const ALWAYS_LOADED = ["find", "search", "outline", "show"];

/** For clients that list MCP tools as deferred: without this, the first search happens before any are loaded. */
export const DEFERRED_LINE =
  "If sgx's tools are listed as deferred, load them before your first search (ToolSearch `select:mcp__sgx__find,mcp__sgx__search,mcp__sgx__outline,mcp__sgx__show`; `where`, `edit`, `impact`, `context` and `hunt` the same way when you need them). A grep over indexed code is blocked by sgx's guard and answered with the sgx equivalent.";

export const INSTRUCTIONS = `${ROUTING_LINE}

- \`find <name>\` / \`where <question>\`: locate code. \`search <text>\`: any string in code and docs, each hit placed in its symbol or section, with its line number — often enough to go straight to a ranged Read or an Edit, without a \`show\`.
- \`outline <paths>\`: skeletons of files or directories, many per call — instead of reading or listing them.
- \`show <handles>\`: exact source of a symbol or Markdown section — instead of reading around it or \`sed -n\`. Long bodies are trimmed: \`range\`, \`around\` or \`full\`.
- \`edit <handle>\`: \`old\`/\`new\` unique inside the symbol, or \`body\` for all of it. Answers with the diff and \`check\`. A mechanical rename across files is one \`sed -i\` over the files \`search\` lists, not an \`edit\` per site.
- \`context <task>\`: what a task touches, packed to a budget. \`impact\`: callers and blast radius of a symbol, or of your diff.
- \`hunt <symptom>\`: the code behind a failure — quote the failing test and paste the error. \`status [paths]\`: index freshness and per-file cost.

These tools do not dead-end: \`where\` falls back to name search, \`impact\` with no target reads your diff, \`outline\` on an unknown path names the closest ones. A weak answer is not a reason to go back to grep.

Handles (\`@a1b2c\`) are stable ids: pass them back instead of re-searching.`;
