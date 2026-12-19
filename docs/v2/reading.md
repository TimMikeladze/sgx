# Read and explore code

Agents should be able to investigate an unfamiliar feature in one lookup, then read the exact code they need together. Keep normal shell tools available and respect tool lists, ignored files and context limits.

- [x] Read exact source for indexed paths, ranges and symbols in a single bounded batch. Include source locations, dependencies and a way to continue.
- [x] Explore a feature by combining ranked code, path names, imports, references, notes and tests. Return useful source and selectors for deeper reads.
- [x] Expose both operations through the CLI, JSON and MCP. Encourage both hosts to start with the right tool.
- [x] Suppress weak automatic matches and detect repeated reads without blocking tools or hiding changed code.
- [x] Check the CLI, package, MCP and hooks, compare against a multi-file page investigation, and update generated references.

Measure coverage and context size separately. A command returning the expected files cannot establish how often an agent will choose it or how many tokens it will save.

## Choose a starting point

```sh
sgx explore "How does login store sessions?"
sgx read src/auth/login.ts src/auth/store.ts#SessionStore
sgx read src/auth/login.ts:6-9 src/util/format.ts#formatName --budget 5000 --json
```

Use `explore` for an unfamiliar feature and `read` when you know the targets. The same operations are available over MCP as `explore` with `{"query":"login"}` and `read` with `{"targets":["src/auth/login.ts#login","src/auth/store.ts"]}`. Both accept a numeric `budget`. Use `find` to locate an implementation by behavior, `ask` to recover a decision and `trace` for execution order.

### Explore

The query can name a path, a feature or a symbol. Search and path matches seed a lookup of imports, resolved references and files that import those matches. Dependencies used by several matching files get priority. Each entry explains why it appeared and gives a selector for the next read. A test import is evidence of a connection, not proof of coverage.

The map includes up to eight source files and two test files. Each can show two anchored notes and one representative definition or range. Long results include continuation selectors. The default budget is 12,000 characters. Small budgets can return just the map. Check `truncated` in JSON before assuming you've seen every selected excerpt. These are ranked suggestions. Verify relevant code before making a change.

### Read

Pass one to 24 targets. A path reads the entire file. Use `path#qualname` for a function, class or method, `path:12-25` for an inclusive range, or `path:12` for a single line. A unique symbol name or an indexed handle also works. Ambiguous symbols return possible ranges. Quote targets containing shell metacharacters.

The default budget is 40,000 characters. Both commands accept 500 to 120,000 characters for rendered text. The JSON envelope and error details can take additional space. When the source exceeds the budget, short reads finish first and long ones share the remainder. Results stay in request order. Repeated identical spans collapse to one result. The reader adds up to six dependency selectors per reading if space remains.

Use the exact `next` selector to resume, including the column if a long line split. With an unchanged file, concatenating the JSON `text` values recovers the original selected text, including line endings. Retry `pending` targets separately. `issues` reports failures by target. A batch with some successful reads succeeds. A batch without readable targets fails.

Only local indexed UTF-8 text files up to 2 MB are eligible. Paths that resolve outside the checkout are rejected. If a file changed since indexing, a path or explicit range reads the current text without dependency hints. Symbol reads ask for a refresh to avoid quoting the wrong lines. Run `sgx index` to refresh the checkout.

## Agent behavior

The MCP instructions and session hook recommend available tools. Explicit `mcpTools` and `SGX_MCP_TOOLS` lists still apply. Add `explore` and `read` to a restricted list to opt in. Reconnect if the host still shows the previous list after SGX announces a change.

The pre-tool hook compares path and content hashes for plain `cat` and unrestricted `Read` requests using the local session ledger. It gives at most one reminder per session. A prior request may have failed. The hook never blocks the read. Partial reads, pipelines and the opencode note plugin skip that reminder. Grep suggestions need evidence for at least two subject terms. A local draft covering several files stays out of automatic file notes unless the title names that path. Topic lookup can still retrieve it.

## Verification

On one application page, a single feature query surfaced all seven targets from a previous investigation and a related test. The map and excerpts used 9,232 characters. A single batch of six whole files and one schema definition returned 35,867 characters including headings and dependencies. The source matched the checkout exactly. These are observations from one example using local MCP clients, with no model calls.
