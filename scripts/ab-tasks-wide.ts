/**
 * Wide tasks for this repository: questions whose answer is spread over a dozen modules, the case
 * sgx is built for (docs/token-budget.md, phase 5: 24–60% cheaper on audits). Keys list what a
 * complete answer names; they were computed from the source at the commit these ran on.
 */
import type { AbTask } from "./ab-tasks.ts";

const READ_ONLY = "Answer from the code; do not change any file. Be complete: the answer is spread across the repository.";

export const TASKS: AbTask[] = [
  {
    id: "wide-env",
    kind: "explore",
    prompt: `List every environment variable that sgx's source code (src/, not tests) reads, grouped by what it controls. ${READ_ONLY}`,
    key: [
      "guard and hooks: SGX_GUARD, SGX_DISABLE, CLAUDE_PROJECT_DIR",
      "MCP tools: SGX_EDIT, SGX_MCP_TOOLS, SGX_AUTO",
      "session start and transparent mode: SGX_START_MAP_BUDGET, SGX_TRANSPARENT_SEARCH_HITS",
      "telemetry and client identity: SGX_USAGE, SGX_SESSION, SGX_CLIENT, SGX_CLIENT_VERSION, SGX_TRACE",
      "shims and shells: SGX_AGENT, SGX_USER_ZDOTDIR, ZDOTDIR, BASH_ENV, PATH",
      "locations: SGX_HOME, XDG_DATA_HOME, HOME, SGX_WORKSPACE",
      "offline and fixtures: SGX_OFFLINE, SGX_GITHUB_FIXTURE, SGX_SEMANTIC_FIXTURE, SGX_DEBUG",
    ],
  },
  {
    id: "wide-opengraph",
    kind: "explore",
    prompt: `Which modules outside src/db open the graph database directly with openGraph (not tests)? List each file. ${READ_ONLY}`,
    key: [
      "src/claude: hook.ts, init.ts, transparent.ts",
      "the CLI entry points: src/improve/cli.ts, src/index/cli.ts, src/telemetry/cli.ts, src/watch/cli.ts",
      "src/mcp/session.ts",
      "src/telemetry/record.ts and src/watch/edit.ts",
      "src/workspace: links.ts, scope.ts, sibling.ts",
      "no file is listed that does not call openGraph",
    ],
  },
  {
    id: "wide-sgx-dir",
    kind: "explore",
    prompt: `What can sgx write under a repository's .sgx directory? List each file or subdirectory with the module that writes it. ${READ_ONLY}`,
    key: [
      "graph.db (src/db/graph.ts, which also writes a .gitignore of `*`)",
      "hooks/: twin-hook markers and per-session reads-*.json tallies (src/claude/hook.ts)",
      "bin/ shims, zsh/ startup files and shims.jsonl (src/claude/shims.ts)",
      "trace flag and trace.log (src/claude/trace.ts); instructions.md (src/improve/guidance.ts)",
      "journal.db (src/loop/dispatch.ts); hunts.jsonl and work.jsonl (src/loop/record.ts)",
      "sources/ and sources.toml (src/sources/store.ts)",
      "github.json and semantic.json fixtures (src/github/fixture.ts, src/semantic/fixture.ts)",
    ],
  },
  {
    id: "wide-spawn",
    kind: "explore",
    prompt: `Which modules in src/ (not tests) start child processes, and what does each one run? ${READ_ONLY}`,
    key: [
      "src/git/git.ts runs git",
      "src/github/token.ts runs the gh CLI for a token",
      "src/harness/capture.ts and src/harness/checks.ts",
      "src/loop/commits.ts, src/loop/runner.ts and src/loop/worker.ts",
      "src/ui/runs.ts",
      "src/claude/shims.ts (transparent shims run sgx's answer through sh) and the opencode plugin template in src/claude/opencode.ts",
    ],
  },
];
