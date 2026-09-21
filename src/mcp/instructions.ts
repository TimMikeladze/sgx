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
 * them at session start (`_meta["anthropic/alwaysLoad"]`). The rest stay deferred: they are seldom
 * the first call, and each one loaded is schema paid for in every session.
 */
export const ALWAYS_LOADED = ["find", "search", "where", "outline", "show", "edit", "context", "impact", "check"];

/** For clients that list MCP tools as deferred: without this, the first search happens before any are loaded. */
export const DEFERRED_LINE =
  "If your client lists sgx's tools as deferred, load them before your first search (e.g. ToolSearch `select:mcp__sgx__find,mcp__sgx__search,mcp__sgx__where,mcp__sgx__outline,mcp__sgx__show,mcp__sgx__edit,mcp__sgx__context,mcp__sgx__impact`). A grep over indexed code is blocked by sgx's guard and answered with the sgx equivalent.";

export const INSTRUCTIONS = `${ROUTING_LINE}

- \`where <question>\` / \`find <name>\`: locate code — instead of grep.\n- \`search <text>\`: any string — an error message, a config key, a phrase in a doc — in code and docs, each hit placed in its symbol or section — instead of grep.
- \`outline <paths>\`: skeletons of files or directories, many per call — instead of reading files or listing directories to see what is in them.
- \`show <handles>\`: exact source of a symbol, or of a section of a Markdown document — instead of reading the file around it or slicing it with \`sed -n\`. Long bodies come back trimmed: \`range\` or \`around\` for one part, \`full\` for all.
- \`edit <handle>\`: change a symbol or section — \`old\`/\`new\` where \`old\` need only be unique inside it, or \`body\` for the whole of it — instead of a heredoc or an edit that resends lines to be unique in the file. It answers with the diff and \`check\`.
- \`context <task>\`: everything a task touches, packed to a token budget — instead of exploring file by file.
- \`impact\`: callers and blast radius of a symbol, or of your working diff — before editing.
- \`hunt <symptom>\`: which code explains a failure — instead of reading suspects one by one. Quote the failing test's name and paste the error: it ranks the candidates, runs the tests that tell them apart, and either names the culprit or hands you its best one with the evidence.
- \`status [paths]\`: what is indexed, how fresh it is, and per-file lines and token cost — instead of \`ls\`, \`wc -l\` or stat-ing the index.
- \`check\`: contract drift against HEAD — after editing.

These tools do not dead-end: \`where\` falls back to name search when the repository has no semantic
layer, \`impact\` with no target reads your diff, and \`outline\` on an unknown path answers with the
closest ones. A weak answer is not a reason to go back to grep.

Read a whole file when a tool has sent you there and you need what it elided. Handles (\`@a1b2c\`) are stable ids: pass them back instead of re-searching.`;
