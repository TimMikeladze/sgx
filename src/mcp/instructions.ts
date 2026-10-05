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
  "sgx indexes this repo — prefer its MCP tools (where, find, search, outline, show, edit, context, impact, status) over grep, find, ls and whole-file reads.";

/**
 * The tools an agent needs before its first search, so the server asks a deferring client to load
 * them at session start (`_meta["anthropic/alwaysLoad"]`). The rest stay deferred, named in the
 * client's tool list and loaded on first use: each one loaded up front is schema paid for in every
 * session, and a short task never touches them.
 */
export const ALWAYS_LOADED = ["find", "search", "outline", "show", "mindmap"];

/**
 * Tools a coding agent almost never calls (telemetry: 0–2 calls each across this repository's
 * sessions), left out of `tools/list` for Claude Code, Codex, opencode and fx. Each listed tool is
 * paid for in every session, deferred or not. They still answer when called, so a client that knows
 * them (Jev's `lookup_*`) is unaffected; `SGX_MCP_TOOLS=all` lists them again.
 */
export const AGENT_HIDDEN = ["lookup_candidates", "lookup_materialize", "flavors", "docs", "changes", "git", "pr", "note"];

/** Whether an MCP client is a coding agent, by the name it gives in `initialize`. */
export const isCodingAgent = (client: string | undefined): boolean => /claude|codex|opencode|\bfx\b/i.test(client ?? "");

/** For clients that list MCP tools as deferred: without this, the first search happens before any are loaded. */
export const DEFERRED_LINE =
  "If sgx's tools are listed as deferred, load them before your first search (ToolSearch `select:mcp__sgx__find,mcp__sgx__search,mcp__sgx__outline,mcp__sgx__show`; `where`, `edit`, `impact`, and `context` the same way when you need them). A grep over indexed code is blocked by sgx's guard and answered with the sgx equivalent.";

export const INSTRUCTIONS = `${ROUTING_LINE}

- \`find\` / \`where\`: locate code. \`search\`: any text in code and docs; hits carry their symbol and line number, often enough for a ranged Read or an Edit without a \`show\`.
- \`outline <paths>\`: skeletons, many per call — instead of reading or listing. \`show <handles>\`: exact source of a symbol or section (\`range\`, \`around\`, \`full\`).
- \`edit <handle>\`: \`old\`/\`new\` unique inside the symbol, or \`body\`. A rename across files is one \`sed -i\` over the files \`search\` lists.
- \`context\`, \`impact\`, \`status\`: a task's code, blast radius, index freshness.
- \`mindmap\`: the map the user watches beside you. Keep it current: topics anchored to the symbols/files they cover; a design choice for the user as a \`decision\` with 2-4 options (set \`chosen\` once settled); suggestions as \`idea\`, problems as \`risk\`, work as \`task\`; \`focus\` the node you work in. Labels ≤ 5 words, ~6 children per node. Action \`inbox\` holds what the user sent from the page; frozen/ask-first topics are theirs.

Tools not loaded yet load through ToolSearch (\`select:mcp__sgx__<name>\`). None dead-ends: a weak answer is not a reason to grep. Handles (\`@a1b2c\`) are stable ids.`;
