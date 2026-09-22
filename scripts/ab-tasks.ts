/**
 * The tasks `bun run ab` runs in both arms (docs/ab.md). Each carries its answer key, written with
 * the task: the judge scores against it, so an answer cannot win by sounding sure.
 */

export type Kind = "explore" | "bug" | "edit" | "refactor";

/** A one-string replacement, applied and committed before the agent starts (bug tasks). */
export interface Seed {
  file: string;
  from: string;
  to: string;
}

export interface AbTask {
  id: string;
  kind: Kind;
  prompt: string;
  /** What a right answer contains, or what a right change does. */
  key: string[];
  /** Bug tasks: the broken line, committed in both arms. */
  seed?: Seed;
  /** Bug tasks: the test command whose failing output is pasted into the prompt. */
  failing?: string;
  /** Edit, refactor and bug tasks: must exit 0 after the agent is done. */
  check?: string;
  /**
   * A type-check to run after the agent is done, whose `path(line,col): error TS…` lines are
   * counted as defects — the ones in files the diff did not touch are callers the change broke
   * (docs/superpowers/plans/2026-09-22-next-prompts.md §A).
   */
  typecheck?: string;
}

const READ_ONLY = "Answer from the code; do not change any file.";

export const TASKS: AbTask[] = [
  {
    id: "explore-guard-read",
    kind: "explore",
    prompt: `When does sgx's guard deny a Read of a file, and with what line thresholds? Name the function and constants involved. ${READ_ONLY}`,
    key: [
      "decide() in src/claude/guard.ts (read branch)",
      "READ_LINES = 200: files at or under it are never denied",
      "an unranged read of a longer indexed file is denied",
      "RANGE_LINES = 250: a ranged read wider than it (or with no end) counts as a whole-file read",
      "SESSION_READ_LINES = 400: ranged reads of one long file add up across a session and are denied past it",
      "unindexed files and files outside the repository are allowed",
    ],
  },
  {
    id: "explore-tool-calls-writers",
    kind: "explore",
    prompt: `List every place that writes to (inserts, updates or deletes rows of) the tool_calls table, with file and function. ${READ_ONLY}`,
    key: [
      "UsageRecorder.write in src/telemetry/record.ts inserts",
      "pruneUsage in src/telemetry/record.ts deletes the oldest rows",
      "clearUsage in src/telemetry/record.ts deletes all rows",
      "src/db/migrations.ts updates outcome and client in migrations",
    ],
  },
  {
    id: "explore-always-load",
    kind: "explore",
    prompt: `How does sgx decide which of its MCP tools a client like Claude Code loads at session start, and which stay deferred? ${READ_ONLY}`,
    key: [
      "ALWAYS_LOADED in src/mcp/instructions.ts: find, search, outline, show",
      "createMcpServer (src/mcp/server.ts) marks those tools with _meta anthropic/alwaysLoad",
      "the rest stay deferred behind ToolSearch",
      "AGENT_HIDDEN tools (lookup_*, flavors, docs, changes, git, pr, note) are left out of tools/list for coding-agent clients unless SGX_MCP_TOOLS=all, but still answer when called",
      "mergeMcp (src/claude/init.ts) removes a server-wide alwaysLoad: true, which would load all tools; alwaysLoad: false is kept",
    ],
  },
  {
    id: "explore-session-start",
    kind: "explore",
    prompt: `What does \`sgx hook session-start\` print into the agent's context, in order, and what stops it printing twice when both project and user hooks are installed? ${READ_ONLY}`,
    key: [
      "ROUTING_LINE, then DEFERRED_LINE — both left out under Claude Code (CLAUDE_PROJECT_DIR set), whose MCP server instructions carry them",
      "the repo map (repoMap, START_MAP_BUDGET = 750, half of sgx map's default)",
      "open errors from check on the diff, if any",
      "a stale-semantic-layer note, if any",
      "the learned guidance block (readGuidance), if any — skipped under Claude Code (CLAUDE_PROJECT_DIR set), whose MCP server instructions already carry it",
      "indexing and recall failures (e.g. a database locked by the MCP server) are logged, not fatal: the map still prints",
      "claimEvent in src/claude/hook.ts: first hook of a session/kind/target within TWIN_WINDOW_MS answers, the twin stays quiet (marker files in .sgx/hooks)",
    ],
  },
  {
    id: "bug-heredoc",
    kind: "bug",
    prompt: "This test fails. Find the root cause and fix it (the code, not the test).",
    seed: { file: "src/claude/guard.ts", from: "([A-Za-z_][\\w-]*)\\2/g", to: "([A-Za-z_][\\w-])\\2/g" },
    failing: "bun test src/claude/guard.test.ts",
    check: "bun test src/claude/guard.test.ts",
    key: [
      "root cause: the heredoc tag regex in stripHeredocs (src/claude/guard.ts) matches only a two-character tag",
      "fix restores [\\w-]* so the whole tag (EOF) matches and the body is stripped",
      "no test was changed",
    ],
  },
  {
    id: "bug-ok-since",
    kind: "bug",
    prompt: "This test fails. Find the root cause and fix it (the code, not the test).",
    seed: { file: "src/telemetry/usage.ts", from: "o.ts > e.last_ts", to: "o.ts < e.last_ts" },
    failing: "bun test src/improve/improve.test.ts",
    check: "bun test src/improve/improve.test.ts src/telemetry",
    key: [
      "root cause: the ok_since subquery in usageSummary (src/telemetry/usage.ts) counts successful calls before the error instead of after",
      "fix: o.ts > e.last_ts",
      "no test was changed",
    ],
  },
  {
    id: "bug-session-reads",
    kind: "bug",
    prompt: "This test fails. Find the root cause and fix it (the code, not the test).",
    seed: { file: "src/claude/hook.ts", from: "(id === call ? sum : sum + n)", to: "(id === call ? sum + n : sum)" },
    failing: "bun test src/claude/claude.test.ts -t sessionReads",
    check: "bun test src/claude/claude.test.ts",
    key: [
      "root cause: sessionReads().seen in src/claude/hook.ts counts only the current call's own entry and skips every other call's",
      "fix: skip the entry whose id is the current call, sum the rest",
      "no test was changed",
    ],
  },
  {
    id: "edit-schema-cost",
    kind: "edit",
    prompt: "Make `sgx mcp --schema-cost` print one more line after the header: `always loaded: <n> tools · ~<tokens> tok` — the tools a client loads at session start and their estimated schema tokens. Keep --json working (add the same numbers to its output). Update the existing test.",
    check: "bun run typecheck && bun test src/mcp/mcp.test.ts",
    key: [
      "schemaCost / renderSchemaCost in src/mcp/server.ts gain the always-loaded count and tokens",
      "the count comes from the tools marked alwaysLoad (ALWAYS_LOADED), not a hard-coded 4",
      "the JSON output includes the new numbers",
      "the schema-cost test in src/mcp/mcp.test.ts asserts the new line",
    ],
  },
  {
    id: "edit-rename-twin",
    kind: "edit",
    prompt: "Rename TWIN_WINDOW_MS to TWIN_HOOK_WINDOW_MS everywhere it appears, code and docs.",
    check: "bun run typecheck && ! git grep -n TWIN_WINDOW_MS -- src docs README.md && bun test src/claude/claude.test.ts",
    key: ["every occurrence renamed, including the comment in claimEvent", "no other behaviour changed"],
  },
  {
    id: "edit-session-cap",
    kind: "edit",
    prompt: "Raise the guard's per-session ranged-read cap from 400 to 500 lines. Update tests and docs that state the old number.",
    check: "bun test src/claude/guard.test.ts",
    key: [
      "SESSION_READ_LINES = 500 in src/claude/guard.ts",
      "the guard test's numbers updated to fit 500 (e.g. the read that hits the cap and the expected message)",
      "any doc stating 400 for this cap updated",
    ],
  },
  {
    id: "refactor-session-reads",
    kind: "refactor",
    prompt: "Move `sessionReads` out of src/claude/hook.ts into a new module src/claude/reads.ts. Update every import. No behaviour change.",
    check: "bun run typecheck && test -f src/claude/reads.ts && ! git grep -n 'export function sessionReads' src/claude/hook.ts && bun test src/claude",
    key: [
      "src/claude/reads.ts exports sessionReads with the same body and doc comment",
      "hook.ts imports it from ./reads.ts",
      "claude.test.ts imports it from ./reads.ts (or via hook re-export)",
      "no unused imports left in hook.ts (readFileSync, writeFileSync only if still used)",
    ],
  },
  {
    id: "refactor-shell-quote",
    kind: "refactor",
    prompt: "`shellQuote` is defined twice, identically, in src/claude/init.ts and src/claude/fx.ts. Keep one exported definition and use it from both. No behaviour change.",
    check: "bun run typecheck && test $(git grep -c 'const shellQuote = ' -- src | wc -l) -eq 1 && bun test src/claude",
    key: ["exactly one shellQuote definition, exported", "the other file imports it", "behaviour unchanged"],
  },
];
