# sgx for agents

sgx is a local code knowledge graph that lets coding agents ask in symbols instead of reading files. Built on [tree-sitter](https://tree-sitter.github.io/tree-sitter/) and SQLite, it answers `find`, `outline`, `impact` and `check` from one index, to a person and to a model alike. Made by [linesofcode](https://x.com/linesofcode).

## Install

```sh
cd /path/to/your/repository
bunx sgx.sh init --global      # wire your agents once, for every repository
bunx sgx.sh init --claude      # or index this repository and merge Claude Code configuration
bunx sgx.sh init --codex       # the same, for Codex (.codex/config.toml)
bunx sgx.sh init --fx          # the same, for fx (.mcp.json and AGENTS.md)
bunx sgx.sh init --opencode    # the same, for opencode (opencode.json and AGENTS.md)
bunx sgx.sh find login
bunx sgx.sh ui
```

`bunx sgx.sh init --claude` merges the MCP server and both hooks into the repository's own config; `--global` wires the agents themselves, once, for every repository.

## The smallest useful run

```text
$ sgx find login --limit 3
@twtp1 fn    login(user: User, opts: LoginOpts = {}): Session   src/auth/login.ts:17
@89nj2 iface interface LoginOpts                                src/auth/types.ts:6
@jwcqd fn    testLogin(): void                                  tests/login.ts:3
```

Handles like `@twtp1` are stable ids: pass one back to `show` instead of searching again.

## Tools

| Tool | Inputs | Result |
| --- | --- | --- |
| `find` | `query`, `limit=20` (1–200) | L1 symbol lines |
| `outline` | `path` or `paths[]` | Skeletons of files and directories, many per call |
| `search` | `query` (literal or `/regex/`), `paths=[]`, `limit=40` | Text hits grouped by enclosing symbol or section |
| `show` | `handles[]`, `fresh=false`, `range?`, `around?`, `full=false` | L3 source with session deduplication; long bodies trimmed |
| `edit` | `handle` plus `old`/`new` (`old` unique within the symbol) or `body` (the whole symbol) | A short unified diff and `check`'s findings for the file |
| `context` | `task`, `budget=4000` (200–50000), `working_set=false` | Packed text, estimates and dropped handles |
| `impact` | `target?` (no target means the working diff), `depth=3` (1–6) | Callers, tests and co-change |
| `hunt` | `symptom`, `rounds=6` (0–12), `dry_run=false` | Ranked suspects, the probes it ran, and the verdict; `structuredContent` carries the culprit |
| `changes` | none | Feed since this session's last call |
| `check` | `scope="diff"`, `"all"`, or a path | Guard findings |
| `docs` | `target?`, `stale=false` | Which documents cover which code, or what has fallen behind |
| `note` | `handle`, `text` | Stored anchored note |
| `flavors` | `evidence=false` | Ecosystems by package |
| `where` | `query`, `limit=10`, `route=false` | Symbols by concept with calibrated confidence, falling back to name search; `route` spends one model call |
| `recall` | `query`, `kind?` (`turn`, `commit`, `branch`), `limit=5` | Past agent turns, commits and unmerged branches matching the words, each with the handles and files it touched and which have changed since |
| `git` | `what="status"`, `"log"` or `"owners"`, `path`, `limit=20` | Working tree, commit log, or a file's authors |
| `pr` | `number?`, `state="open"` | Pull request list, or one with its changed symbols, callers, tests and downstream repositories |
| `status` | `paths=[]` | Epoch, when the index was built, counts, semantic coverage; with paths, per-file lines, symbols and token cost |
| `lookup_candidates` | `query`, `kind`, `limit`, `budget`, `expand` | Structured versioned candidates and provenance |
| `lookup_materialize` | `expected`, `handle`, `budget` | Source for the selected snapshot, or stale result |

## Three mistakes that waste the context window

1. Grepping the repository instead of `where` / `find`, and reading a whole file instead of `outline` / `show`. `sgx improve` measures exactly this and rewrites the session instructions.
2. Treating an edge as type-checked. Resolution is syntactic, every edge carries a confidence, and inferred ones print `~`.
3. Asking `where` before `sgx enrich`. Without the semantic layer it reports a finding, not an answer.

Full reference: https://sgx.sh/reference
