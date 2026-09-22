# sgx v0.1 — a live code knowledge graph for agents and people

sgx indexes a repository into a SQLite graph (files, symbols, calls,
imports, tests, git history) and keeps it current while the code changes. It
answers the questions an agent spends most of its tokens on — *where is it,
what does it look like, who uses it, what breaks if I change it, what changed
since I last looked* — in the fewest tokens that still carry the answer. The
same graph drives a local web UI for people.

One Bun package. `bun:sqlite` store. Tree-sitter (WASM) parsing. A CLI, an MCP
server, Claude Code and Codex hooks and a web UI, all over one core library.

## What is new here

Existing tools (ctags, LSP servers, Aider's repo map, Sourcegraph, GitNexus,
Serena) answer navigation questions. sgx is built around the agent's token
budget and the fact that code changes under the agent while it works.

1. **Fidelity ladder.** Every symbol renders at four levels: L0 name and
   location, L1 signature, L2 signature + doc + member outline with bodies
   elided (`{ … 34 lines }`), L3 full source. Outlines carry a handle per
   symbol, so the agent reads the skeleton and expands only what it needs.
2. **Budgeted context packing.** `context("<task>", budget)` picks the
   relevant subgraph by personalized PageRank from the task's seeds, then
   spends the budget greedily on the best relevance per token: the core at
   L3, its neighbours at L1–L2, the periphery at L0. The header says what was
   left out and how to expand it.
3. **Session ledger ("context HMR").** The MCP server remembers which symbol
   versions (by body hash) it already sent in this session. Sending the same
   unchanged body again becomes a one-line reference; a changed one is sent in
   full and marked changed. `changes` tells the agent what moved under it
   since its last look, including a person's edits in the editor.
4. **Edit-time guard.** After every edit (a Claude Code PostToolUse hook), the
   graph is updated for that file and sgx reports what the edit broke
   elsewhere: callers of a changed signature that weren't updated, removed
   exports still imported, new import cycles, architecture-rule violations.
   Silent when clean.
5. **Blast radius with evidence.** `impact` combines static callers (with
   confidence), the tests that reach the target, and git co-change partners —
   the hidden coupling the static graph can't see.
6. **Anchored notes.** People and agents attach notes to symbols ("why this
   retries twice", "never call from the request path"). Notes travel with the
   symbol's handle, appear in outlines and context, and are flagged `stale`
   when the symbol's body changes after the note was written.
7. **Cache-stable output.** Every renderer is deterministic (stable ordering,
   no timestamps in bodies), so repeated context blocks hit prompt caches.
8. **See what the agent sees.** The UI renders the exact text an agent would
   get for a query and budget, with its token estimate and what was dropped.
9. **Honest about precision.** Resolution is syntactic, not type-checked.
   Every edge carries a confidence; inferred edges print with a `~`. sgx
   never claims a call graph is complete.
10. **Measured, not claimed.** `bun run bench` measures index speed,
    incremental latency, query latency and bytes saved on a generated repo.

## Pieces

### 1. Store (`src/db/`)

`<repo>/.sgx/graph.db`, WAL, `foreign_keys=ON`, `busy_timeout=5000`,
`synchronous=NORMAL`. `.sgx/` holds its own `.gitignore` containing `*`, so
the indexed repo's `.gitignore` is never edited. Migrations are TypeScript
string constants applied in order and recorded in `migrations`.

Tables (columns may grow; these are the contract):

- `files(id, path UNIQUE, lang, hash, size, mtime_ms, loc, epoch)`
- `symbols(id, file_id, parent_id, handle UNIQUE, name, qualname, kind,
  start_line, end_line, start_byte, end_byte, signature, doc, exported,
  complexity, sig_hash, body_hash, epoch)`. Each file also has one symbol of
  kind `module` (qualname `""`) so file-level edges are symbol edges too.
- `refs(id, file_id, from_symbol_id, name, member_of, kind, line, import_source)`:
  every unresolved reference as written (call, reference, import, extends,
  implements). Kept so edges can be re-resolved when a new symbol appears.
- `locals(file_id, scope_id, name, type_name)`: a name bound to a declared type
  in a scope, read from parameter and variable annotations and `new X()`. The
  resolver binds a member call's receiver through these (rule 2b); code with no
  annotations records nothing and falls back to the name-match rules.
- `edges(src, dst, kind, confidence, line)` with kinds `calls`, `references`,
  `imports`, `extends`, `implements`, `tests`. Indexed on `(src, kind)` and
  `(dst, kind)`.
- `cochange(file_a, file_b, count, support)` and `churn(file_id, commits,
  commits_90d, last_commit_ts, authors)` from git history.
- `commits(sha, parents, author_name, author_email, author_ts, committer_email,
  commit_ts, subject, body, insertions, deletions, files, merge)`,
  `commit_files(sha, path, status, insertions, deletions)`,
  `authors(email, name, commits, first_ts, last_ts, insertions, deletions, files)`,
  `file_owners(path, email, commits, insertions, deletions, last_ts)`,
  `branches(...)`, `tags(...)`, `remotes(name, url, host, owner, repo)`: the local
  git model, all from one log pass plus three ref reads (migration 6).
- `gh_repo`, `gh_pulls`, `gh_pull_files`, `gh_reviews`, `gh_checks`, `gh_issues`:
  the GitHub layer as a provider left it, with `provider` and `synced_ts` on the
  repository row because every one of those rows is a cache of someone else's
  truth (migration 7).
- `changes(epoch, ts, handle, path, kind, detail)`: the change feed (`added`,
  `removed`, `body`, `signature`, `moved`).
- `history(epoch, ts, files, symbols, edges, cold)`: graph size after each
  committed epoch (the last 2000), `cold` = the initial full index; the UI
  draws its sparklines and "+N today" deltas from it (migration 3).
- `notes(id, handle, text, author, created_ts, body_hash_at)`.
- `packages(root, manifest_path, name)`, `flavors(package_root, flavor, label,
  version, confidence, traits_json)`, and `flavor_evidence(...)`: deterministic,
  package-scoped ecosystem detections and their supporting evidence.
- `ledger(session, handle, body_hash, epoch)`; `ledger_resets(ts)`.
- `symbols_fts` (FTS5, `tokenize='trigram'`) over name, qualname, path, doc,
  for substring and fuzzy-ish search; ranked with `bm25`, exact and prefix
  name matches boosted.
- `meta(key, value)`: schema version, current epoch, last index timing.

### 2. Parsing (`src/parse/`)

- Runtime and bundled grammars from `@vscode/tree-sitter-wasm` (runtime, TS,
  TSX, JS, Python, Go, Rust, C#, Java, PHP, Ruby, and CSS in one
  ABI-consistent bundle). **Do not** use
  `web-tree-sitter` with `tree-sitter-wasms`: their ABIs don't match and every
  grammar fails to load (verified).
- Every `.wasm` is imported with `with { type: "file" }` and loaded from
  bytes (`Parser.init({ wasmBinary })`, `Language.load(bytes)`), so the
  compiled binary runs alone from any directory (verified with
  `bun build --compile`).
- One extractor per language. Bundled code grammars use tree-sitter queries
  in `src/parse/queries/<lang>.ts`; lightweight document/configuration
  extractors use source spans and emit the same worker-safe records. Output
  includes symbols (name, qualname, kind, ranges, signature text, first doc
  comment, exported flag, complexity = 1 + branch nodes), refs and imports.
- Deep code-language support:
  - **TypeScript, TSX, JavaScript** (deep): functions, arrow functions bound
    to consts, classes, methods, interfaces, type aliases, enums, exported
    consts; ES imports/exports, re-exports, `require`, dynamic `import()` with
    a literal. JSDoc as doc.
  - **Python**: functions, classes, methods, module constants; `import` and
    `from … import`, relative imports; docstrings as doc.
  - **Go**: funcs, methods (receiver in qualname `T.Method`), types,
    interfaces; imports; doc comments.
  - **Rust**: functions, structs, enums, traits, impl methods, types and
    constants; `mod`/`use`; crate-local resolution; doc comments and tests.
  - **C#, Java, PHP, Ruby**: namespaces/modules, classes and interfaces,
    functions/methods, imports and calls, with repository-local resolution.
- Structural support optimized for compact agent context:
  - **Lua and Racket**: definitions, imports/requires and calls.
  - **Markdown**: heading hierarchy and local links.
  - **JSON and YAML**: container key paths and local `$ref` links, without
    indexing scalar noise.
  - **HTML/HTMX**: IDs, templates, custom elements, local resources and
    `hx-*` route/target references.
  - **CSS**: selectors, custom properties, keyframes, imports and `var()`
    references.
  - **GraphQL** (`.graphql`, `.gql`): types, fields, operations and fragments;
    fragment references and `#import` links. Extraction is tolerant, so valid
    declarations before malformed input remain available.
  - Anything else is indexed as a file with no symbols (still searchable by
    path, still in churn and co-change).
- Parsing runs in a Bun Worker pool of `min(4, cores − 1)` workers; batches
  under 64 files parse inline. Workers must work in the compiled binary (add
  the worker entry to the `bun build --compile` entrypoints).

### 3. Indexing and resolution (`src/index/`)

- **File set:** `git ls-files -co --exclude-standard` when the root is a git
  repo; otherwise a walk that skips `node_modules`, `.git`, `dist`, `build`,
  `.sgx`, `vendor`, `target`. `sgx.json` `include`/`exclude` globs apply
  on top. The same file carries the semantic layer's switches (§14): `enrich`,
  `route`, `narrator` and accepted `concepts`. Files over 1 MB and binary files are skipped.
- **Freshness:** mtime + size fast path, then `Bun.hash` of the content; an
  unchanged hash is a no-op. Each batch of changes commits in one
  transaction and bumps the epoch once.
- **Resolution** (per ref, best first; confidence in brackets):
  1. import binding followed to its source module and export [1.0]
     (TS: relative paths, index files, extensions, `tsconfig.json`
     `paths`/`baseUrl`; Python: package-relative and repo-absolute modules;
     Go: `go.mod` module prefix → package directory);
  2. same-file or same-class definition [0.9];
  2b. the receiver's declared type, read from the annotation in the source
     (`locals`), then its member [0.9] — and when that type is not a node in
     the graph (`Response`, a package's class) the ref resolves to nothing
     rather than falling through;
  3. unique name match in the repo [0.5];
  4. ambiguous name match, one edge per candidate up to 5 [0.2].
  Member calls (`x.foo()`) with an unknown receiver use rules 3–4 on `foo`.
  A member ref whose receiver cannot be named (`f().pop()`) records `"?"` rather
  than no receiver, so the two stay distinguishable. Rules 3–4 are then gated
  (`docs/resolution-precision.md`): no crossing languages, so a TypeScript `body`
  never links to a CSS `body`; a built-in method name on an unbound receiver
  (`items.push`, `re.test`) claims nothing; a bound receiver prefers its own
  file; a local declared inside a function is not a candidate from another file;
  a property read on an unbound receiver resolves at 0.2, not 0.5; a bare
  identifier never resolves to a class member; and a receiver rooted at a
  language global (`JSON.parse`, `Bun.file`) or at a dotted chain whose root is
  typed claims nothing.
  Unresolvable refs stay in `refs` with no edge. External packages are not
  nodes in v0.1.
- **Incremental:** when a file changes, its symbols, refs and outgoing edges
  are replaced; refs elsewhere whose name matches an added or removed symbol
  are re-resolved. Handles of unchanged symbols survive.
- **Ecosystem flavors:** after each changed batch, a cheap package inventory
  combines manifest dependencies, config files, conventions, imports and
  syntax evidence. React, Next.js, Vite, Svelte/SvelteKit, FastAPI, GraphQL
  and HTMX are built in. Detection is package-scoped, supports overlapping
  monorepo workspace globs, and retains confidence, versions, traits and
  evidence. Simple detectors are data-defined in `src/flavors/registry.ts`;
  framework graph enrichment is implemented by adapters in `src/flavors/`.
- **Framework enrichment:** Next.js Pages/App Router pages, layouts, route
  handlers, `proxy` and legacy `middleware`; FastAPI decorated routes;
  GraphQL declarations/operations; and normalized HTMX endpoint links are
  ordinary symbols and edges in the main graph.
- **Handles:** `@` + 5 lowercase base32 chars of a hash of
  `path \0 qualname \0 kind \0 overload-index`, lengthened to 6+ only on a
  collision. Stable across body edits; a rename or move is a new handle
  (recorded as `moved` in the feed when the body hash matches).
  Anywhere a handle is accepted, `path#qualname` and a unique bare name are
  accepted too.
- **Tests:** a file is a test file by `sgx.json` `tests` globs, default
  `**/*.{test,spec}.{ts,tsx,js,jsx}`, `**/test_*.py`, `**/*_test.py`,
  `**/*_test.go`, `test/**`, `tests/**`, `__tests__/**`. A `tests` edge links
  a test file's module symbol to every non-test symbol it reaches through
  `calls`/`references` within 3 hops.
- **Git mining** (`src/git/`): one `git log --raw --numstat` pass (last 2,000
  commits) gives the commit log with per-file status and line counts, per-author
  totals, per-file ownership, and churn and co-change. Merge commits are recorded
  but excluded from churn and co-change; commits touching more than 50 files are
  excluded from co-change. Co-change pairs need ≥ 3 shared commits;
  `support = shared / min(commits_a, commits_b)`. Branches, tags and remotes are
  read in the same pass; the working tree is never stored, because
  `git status --porcelain=v2` is cheap and a cached answer would be wrong the
  moment someone touches a file. Re-mined when HEAD moves, never on every edit.

### 4. Rendering (`src/render/`)

Text, not JSON, for anything an agent reads (JSON costs braces and quotes).
Every CLI command also takes `--json` for scripts and the UI.

```
$ sgx find login
@k3f9a fn     login(user: User, opts?: LoginOpts): Promise<Session>   src/auth/login.ts:12
@q81mz method SessionStore.login(token: string): Session              src/auth/store.ts:40
```

```
$ sgx outline src/auth/login.ts
src/auth/login.ts · 212 lines · outline ~240 tok (full ~1.9k)
@k3f9a export async function login(user: User, opts?: LoginOpts): Promise<Session> { … 34 lines }
  note: retries twice on 503 — the IdP drops the first call after deploys
@p2x1c export class SessionStore {
  @r7t0b get(id: string): Session | undefined { … 5 lines }
  @m4d2e ~stale note
}
```

- Token counts are estimates (~4 chars per token) and always labelled `~`
  or "est."; there is no public Claude tokenizer offline.
- L3 bodies print with line numbers only when asked (`--lines`); the default
  is raw source so it can be edited from directly.
- **Repo map** (`sgx map --budget 1500`): top directories with their most
  central exported symbols at L1, preceded by compact `flavors:` and
  `framework:` lines when present; entry points (package `bin`/`main`,
  `main()` in Go, `if __name__ == "__main__"`), ranked by global PageRank.
  Built for SessionStart injection.

### 5. Context packer (`src/context/`)

`context(task, { budget = 4000, seeds?, workingSet? })`:

1. **Seeds:** handles, `path#name` and file paths named in the task; with
   `workingSet`, symbols in files changed in the git working tree; the symbols
   the task's words match; and, when the repository has been enriched, symbols
   the semantic layer put in a concept the task points at. Seed weights: explicit
   1.0, working set 0.6, words 0.4 × score / best score, concept 0.25 ×
   confidence. Concept seeds rank below word matches deliberately: an earlier
   version that outranked them cut eval recall from 63% to 29%.
   *Word scoring:* words are split into terms (camelCase, snake_case, dots,
   slashes), lowercased, lightly stemmed (`bindings`→`bind`) and stripped of
   English and generic stopwords (`how`, `does`, `get`, `set`, `file`, …). For
   each distinct query term a symbol scores the best place it matches, times
   an IDF: name 1.0, qualname (parents) 0.5, path 0.35; a prefix match
   (`resolve` in `resolver`) counts 0.6; IDF = ln(1 + N / df) with df counted
   per place over the repo's symbols, so common terms count little and role
   words (`handle`, `data`, `info`, …) are further scaled by 0.35. A word that is
   a compound symbol's whole name (`findSeeds`, `pagerank` for `pageRank`)
   adds that name's terms again; symbols in test files count half. Only symbols
   scoring at least 30% of the best are seeds (at most 20). Multi-term matches
   therefore beat single substring hits, and one generic word alone
   never seeds an L3.
   *Background symbols:* a `key` symbol in a `json` or `yaml` file is structure,
   not behaviour, and a task word landing on one ("symbol search ranking" matching
   `symbol` in a config file) is a coincidence. Such symbols are dropped from the
   candidate pool unless named explicitly by handle or path — and kept when the
   filter would otherwise leave the pool empty, because a config key beats an
   empty pack. They stay indexed: `find` and `docs` want them.
2. **Rank:** personalized PageRank (damping 0.85, ≤ 20 iterations, stop at
   Δ < 1e-6) over an in-memory CSR adjacency built once per epoch
   (`Int32Array`/`Float32Array`) from `edges` × confidence. Kind weights:
   calls 1.0, extends/implements 0.8, parent↔child 0.7, references 0.6,
   imports 0.5, tests 0.4, co-change 0.3 (module level). Reverse edges at half
   weight, so callers count as well as callees.
3. **Pack, depth before breadth:** the *primary* seeds (weight ≥ half the
   best, at most 8, best first) go straight to L3 while their sources fit:
   the best may take 90% of the budget, all of them together 80%; a class,
   interface, struct or enum whose source would take over 40% stays at L2 (its
   members can be seeds themselves); a seed that does not fit is shown at the
   highest level that does. Only then does breadth start with what is left:
   repeatedly apply the upgrade (unplaced→L0→L1→L2→L3) with the best score
   gain per estimated token until nothing fits. Non-seeds stop at L2 unless
   in the top 10% of rank, and below 2% of the best rank are not shown. L0 lines
   (name and line only) take at most 25% of the budget. If the whole budget
   could not lift a best seed to L3, nothing else is shown above that seed's
   level. A member shown inside its parent's outline (L2) or source (L3) gets
   no line of its own (a Go method is not inside its receiver's source).
4. **Emit:** grouped by file in path order, symbols in line order, header
   `context · ~3,812/4,000 tok · 14 symbols in 6 files · epoch 41` and a
   footer listing up to 10 dropped handles with their scores. Notes on
   included symbols ride along. Output is deterministic for a given epoch.

### 6. Impact, tests, check (`src/analysis/`)

- `impact <target | --diff> [--depth 3]`: target symbols (for `--diff`, the
  symbols whose line ranges intersect `git diff HEAD` hunks); then direct
  callers/importers with confidence, transitive callers to depth, tests that
  reach them, co-change partners of their files (support ≥ 0.3), and a
  one-line summary (`12 callers in 7 files · 4 tests · 2 co-change partners`).
- `tests <target | --diff>`: test files to run, one path per line, so
  `sgx tests --diff | xargs bun test` works.
- `check [--diff | --file <path> | --all]` findings, one line each,
  `severity rule location message`:
  - `error removed-export` — a removed or renamed exported symbol that other
    files still import or call;
  - `warn signature-changed` — signature differs from HEAD's and N call sites
    in files not changed since HEAD still exist (up to 5 listed);
  - `warn cycle` — an import cycle containing a changed file (Tarjan SCC over
    module imports); with `--all`, every cycle;
  - `warn rule` — a violated `sgx.json` rule
    (`{"rules": [{"name": "core-no-ui", "from": "src/core/**", "to": "src/ui/**"}]}`
    forbids imports from `from` to `to`);
  - `warn open-pr` — a changed file that an open pull request also changes, from
    the cached GitHub layer (never a network call);
  - `info untested` — a changed exported symbol no test reaches;
  - `info dead-export` (`--all` only) — exported, no inbound edges, not an
    entry point or test.
  HEAD's version of a changed file is parsed from `git show HEAD:<path>` in
  memory, never written to the index. Exit 1 when any `error`, else 0.
- `hotspots [--limit 20]`: score = normalised churn_90d × complexity ×
  log(1 + fan-in); one line per file with the three factors.

- `verify-edit`: `check` on the diff, the repository's type-check (`typecheck` script or
  `tsc --noEmit`; errors in untouched files are named as broken callers), then only the covering
  tests (`testsFor` on the changed symbols), first failure first, log in `.sgx/verify.log`. MCP
  `verify_edit`. The pre-edit hook (`src/claude/signature.ts`) compares what a declaration
  requires before and after an Edit — required positional parameters, required keys of a
  destructured options object, the export — and names the call sites (edges of kind `calls`,
  with confidence) that no longer fit; never refuses the edit.

### 7. Live updates (`src/watch/`)

- `fs.watch(root, { recursive: true })`, filtered by the file set rules,
  debounced 30 ms, batched into one transaction and one epoch.
- Long-running processes (`sgx watch`, `sgx mcp`, `sgx ui`) each run a
  watcher. Re-indexing is idempotent (hash check), so two watchers never
  double-apply. Short-lived CLI commands run the mtime/size freshness pass
  first (skip with `--no-refresh`); the hook re-indexes only the files it was
  given.
- `changes [--since <epoch>]` prints the feed, one line per symbol change:
  `M sig @k3f9a login(user) → login(user, opts?)  src/auth/login.ts:12`.
- With `"enrich": "auto"` in `sgx.json` (or `sgx watch --enrich`), a settled
  epoch — 10 s after the last change — spawns the enrichment pass as a detached
  child (`sgx enrich --auto-run`), one enricher per repository, logged to
  `.sgx/enrich.log`. `sgx index` does the same after an explicit run.
- Subscribers: SSE `/api/events` for the UI (`{epoch, changed: n}`), and the
  MCP server's per-session cursor.

### 8. MCP server (`src/mcp/`)

`sgx mcp [--root <dir>]`, stdio, `@modelcontextprotocol/sdk`. Few tools
with short descriptions, because tool schemas are paid on every turn;
`sgx mcp --schema-cost` prints their total size in bytes and ~tokens.

`initialize` carries `instructions` (`src/mcp/instructions.ts`): one line per
tool naming the habit it replaces (grep, opening a file to see what is in it,
reading around a symbol, exploring file by file). Paid once per session, and the
reason the tools get used at all — an agent offered them without routing falls
back to grep and whole-file reads.

| tool | input | returns |
| --- | --- | --- |
| `find` | `query`, `limit=20` | L1 lines with handles |
| `flavors` | `evidence=false` | detected ecosystems by package |
| `outline` | `path` (file or dir) | L2 skeleton(s) |
| `show` | `handles[]`, `fresh=false` | L3 source, ledger-deduped |
| `context` | `task`, `budget=4000`, `working_set=false` | packed context |
| `impact` | `target` or `diff=true`, `depth=3` | callers, tests, co-change |
| `changes` | — | feed since this session's cursor |
| `check` | `scope`: `diff` / `all` / a path | findings |
| `where` | `query`, `limit=20`, `route=false` | symbols by concept, with confidence |
| `git` | `what`: `status` / `log` / `owners`, `path`, `limit` | local history |
| `pr` | `number?`, `state=open` | pull requests, or one with its blast radius |
| `note` | `handle`, `text` | the note as stored |

Every response ends with `· epoch N`. Ledger rules: a body already sent to
this session at the same `body_hash` renders as
`@k3f9a login ≡ unchanged since sent (epoch 38)`; `fresh: true` bypasses it;
the ledger is keyed by server process (one per Claude Code session) and is
cleared when a `ledger_resets` row newer than the session's entries appears.

### 9. Agent integration (`src/claude/`)

- `sgx hook session-start` (SessionStart, all sources): prints the routing line
  (the first line of the MCP instructions, for clients that drop server
  instructions), then the repo map at ≤ 750 tokens (est.; `START_MAP_BUDGET`, half of `sgx map`'s default, since it is paid on every turn) plus open `error`
  findings. On source `compact` it
  also writes a `ledger_resets` row, because compaction dropped what the
  ledger thinks the agent holds.
- `sgx hook pre-tool` (PreToolUse, matcher `Bash|Grep|Glob|Read`; Codex's shell names too): the
  guard. A search, list or read over indexed code is denied with the sgx equivalent and its CLI form;
  work, unindexed paths and piped filters are allowed. `SGX_GUARD=nudge|off`. opencode gets the same
  decision through `.opencode/plugins/sgx.js` calling `sgx guard` (docs/guard.md).
- `sgx hook post-tool` (PostToolUse, matcher `mcp__sgx__.*`): silent unless `sgx trace on` or
  `SGX_TRACE=1`, then a `systemMessage` naming the sgx call and what it returned, logged to
  `.sgx/trace.log`.
- `sgx hook post-edit` (PostToolUse, matcher `Edit|Write|MultiEdit` for Claude
  Code, `apply_patch|Edit|Write|MultiEdit` for Codex): reads
  the hook JSON from stdin, re-indexes the edited file, runs
  `check --file <path>`, and when there are findings prints
  `{"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "<findings>"}}`.
  Prints nothing when clean. Must finish in < 150 ms on a 2k-file repo. The path
  is read from `tool_input.file_path`, `notebook_path` or `path`, covering both
  agents' edit tools.
- `sgx source list|add|show|sync|rm`: remote sources (§15). `add <uri>
  [--as <name>] [--covers <globs>] [--ttl <7d>]` fetches once and writes the
  manifest; `sync [name] [--force] [--stale] [--deadline <s>] [--quiet]`
  reconciles with the manifest and refetches; `rm <name>` drops the rows, the
  mirror and the manifest entry.
- `sgx init [--claude] [--codex] [--fx] [--opencode] [--global] [--sync-sources]`: creates `.sgx/`, runs the first index. With
  `--claude`, merges (never overwrites) a `sgx` server into `.mcp.json` and
  the two hooks into `.claude/settings.json`, using the absolute path of the
  running binary, and prints exactly what it changed. With `--codex`, the same
  into the project-scoped `.codex/config.toml` (`[mcp_servers.sgx]` and
  `[[hooks.*]]`). With `--global`, the same wiring goes to the agent's own
  configuration under `$HOME` (`~/.claude.json`, `~/.claude/settings.json`,
  `~/.codex/config.toml`, `~/.fx/mcp.json`, `~/.fx/AGENTS.md`,
  `~/.config/opencode/opencode.json`, `~/.config/opencode/AGENTS.md`) rather
  than to a repository, and its hooks carry `--git-only` so they stay silent
  outside a git repository; without `--global` no home-directory configuration
  is written. Codex shares Claude Code's hook contract — same stdin JSON, same
  `hookSpecificOutput` — so one hook implementation serves both. TOML is merged
  by appending missing blocks, never reformatted, and detection is textual, so a
  hand-written entry running `sgx hook <sub>` is recognised and left alone. With
  `--fx`, merges the same `sgx` server into `.mcp.json` — fx reads the workspace
  file and accepts `mcpServers` as an alias of its own `mcp` map — and appends a
  marked block to `AGENTS.md`. fx has no command hooks (its lifecycle hooks are
  in-process handlers registered through libfx), so the block carries the routing
  line and asks the agent to run `sgx map` and `sgx check --file <path>` itself,
  and `init` prints a note that fx leaves workspace servers pending until they are
  approved once with `/mcp`. See `docs/fx.md`. With `--opencode`, adds
  `mcp.sgx` (`type: "local"`, one argv `command` array) to the repository's
  `opencode.json` and appends the same shared `AGENTS.md` block — opencode reads
  the file natively and has no config-file hooks either (its lifecycle hooks are
  in-process plugin handlers), so it shares fx's arrangement with no approval
  note. See `docs/opencode.md`.
- `sgx eject [--claude] [--codex] [--fx] [--opencode] [--global] [--keep-index]`: the reverse of
  `init` — takes sgx's hooks, servers, `AGENTS.md` blocks, the opencode plugin, the shims and
  `.sgx/` itself back out, using the same strip helpers `init --reset` uses, so only sgx's own
  entries go. A file left with nothing but sgx's entries is deleted with the directory sgx
  created for it. No agent flag means all four; `--global` ejects from `$HOME`, stripping
  entries but never deleting the agent's own files (the plugin is the exception);
  `--keep-index` leaves `.sgx/` for the next `init`. See `docs/eject.md`.

### 10. Web UI (`src/ui/`)

`sgx ui [--root <dir>] [--port <n>]`: `Bun.serve` with an HTML import
(Bun's full-stack bundler; `development: { hmr: true }` when run from source,
embedded assets in the compiled binary). Port: `--port`, else `$PORT`, else
4817, trying the next ports when busy; logs the real URL. Binds 127.0.0.1.

- React 19, TanStack Router and Query, Tailwind v4, shadcn/ui, lucide icons,
  light and dark mode. Charts with TanStack Charts (`@tanstack/charts`).
- JSON API under `/api/*` over the same core functions as the CLI
  (`stats`, `overview`, `find`, `symbol/:handle`, `file?path=`, `graph`, `context`, `impact`,
  `hotspots`, `modules`, `check`, `changes`, `notes`), SSE at `/api/events`.
  Pages refetch on each new epoch.
- Screens:
  - `/` overview: counts, package flavors, framework symbols, languages, epoch, last index timing, live change
    feed, current findings, ledger savings (bytes not re-sent, est. tokens).
  - `/search?q=` instant symbol search.
  - `/graph`: bounded Cosmos.gl view of the symbol graph, with seed, depth,
    symbol limit and relationship-kind filters encoded in the URL. Selecting a
    point exposes its file, degree and visible incoming/outgoing relationships.
  - `/flow`: xyflow lenses aimed at reading rather than density. The
    architecture lens renders directories as containers that expand to their
    files, with imports aggregated to whichever level is visible and cycles
    flagged; the feature lens stages entry points (framework routes, else
    exported callables no other file reaches) and walks `calls` outward. Lens,
    expansion, seed and depth are in the URL.
  - `/symbol/:handle`: signature, doc, notes (add/edit), source, callers and
    callees with confidence, impact (tests, co-change), and the L0–L3 ladder
    with each level's token estimate.
  - `/file/*`: outline beside source.
  - `/modules`: dependency structure matrix of directories (rows depend on
    columns, cell = import count), cycles highlighted, click a cell for the
    edges.
  - `/hotspots`: scatter of churn against complexity, radius fan-in
    (`scaleSqrt`), colour top-level directory, with the table below.
  - `/context`: the playground — task text and budget in, the exact packed
    text out, token estimate, and the dropped list.
  - `/concepts`: the concept vocabulary, how many symbols carry each, a question
    box answered from the index, and every assignment with its confidence.
  - `/workspace`: every repository in the scope with its counts, branch and
    published packages, and the cross-repo import links between them.
  - `/git`: working tree, commit stream with a selected commit's files, and the
    author table.
  - `/github`: pull requests and issues; `/github/:number` opens one pull
    request's changed files, the symbols in them, everything that reaches those
    symbols, the tests to run, the downstream repositories and the reviewers the
    history suggests.

  The server serves a *scope* of repositories, not one: every `/api/*` call takes
  `?repo=<slug>` and `/api/repos` lists what is being served. `sgx ui --all` opens
  the whole workspace behind one switcher.

### 10b. The harness (`src/harness/`, `src/loop/`)

A leaf pair of modules: nothing else in sgx imports them, and they can be lifted out whole. They
pair the graph's exact answers with `jevlang`, the portable Jev engine, so that every decision is a
typed policy with example cases rather than a prompt (`docs/jev-harness.md`, `docs/harness.md`).

`src/harness/` is the engine and it knows nothing about defects: a **task** runs through a **flow**
of named stages (`route`, `hunt`, `context`, `work`, `verify`, `command`, `finish`, `commit`, plus
whatever a repository registers), in a worktree of its own, against **checks** the orchestrator runs.
`src/loop/` is one flow over that engine — the defect one — plus `hunt`, the policies and the
provider-facing worker.

Flows compose: `flow` runs a named flow, `loop` repeats one until the checks pass, `spawn` runs
sub-tasks inside one task — all sharing the task's worktree, brief and checks. A **plugin**
(`src/harness/plugin.ts`) adds stages, presets, planners and run-level `prepare`/`report` hooks,
loaded by name or from a path in `.sgx/harness.json`. Three ship: `ship` (jev-ship's flow as
configuration), `port` (jev-port's build, planned from the graph — one task per file in scope,
callee before caller, the tests that already cover it as the oracle, for no tokens) and `bun-app`
(a greenfield Bun + Vite + Drizzle app from one line: a written scaffold, a six-task graph, and
`typecheck`/`build`/`tests` as checks rather than instructions).

- **`sgx hunt <symptom>`** — candidates from what the symptom names (a stack frame, a file, a quoted
  failing test case), what the working tree changed, and what those call; one batched judgement
  ranks them; a bisect over the tests that cover them narrows it. Probes are test *cases*, not test
  files, because a probe covering every candidate carries no information. A probe the symptom itself
  reports as failing is applied as evidence and never run.
- **`sgx hunt --since <ref>`** — the same bisect over history. The range is filtered to the commits
  that touched candidate files before the search starts, and each probe is a checkout in a temporary
  worktree.
- **`sgx build <brief>`** — the general case: a planner turns the brief into a task graph (checked,
  never repaired: unknown deps, cycles and duplicate ids are refused), tasks are scheduled by
  dependency and by footprint overlap, each accepted task is one commit, and the run branch
  fast-forwards or merges it in one at a time so later tasks see earlier work. `.sgx/harness.json`
  (layered: `~/.sgx/harness.json`, the repository's committed `sgx.harness.json`, then the local
  `.sgx/harness.json`, objects merging key by key and lists replacing whole)
  configures the flow, the checks, the agents per role, the tiers (with per-task-kind exceptions)
  and the human mode — resolved per field as role → tier → kind → environment → flow step → flags,
  and printed with its provenance by `sgx build agents`; `--resume`
  continues a run from `state.json`; questions go to `sgx-owner`, which answers what is an
  engineering detail and leaves a product, costly or outward decision in the inbox.
- **`sgx loop <symptom>`** — locate, route to a tier from `impact()` and the semantic layer's risk,
  let a worker edit in an isolated worktree through jev's provider spine, run the covering tests,
  and decide. The working tree is never touched and nothing is merged automatically. The brief is a
  `packContext` pack (code only, budgeted) deduped across attempts by one `SessionLedger`; a retry
  feeds the failing test back through `hunt` and carries ranked suspects; a `mutated` provider
  failure ends the run and keeps the branch (docs/fx-harness.md).
- **`sgx loop doctor`** — `discoverProviders` rendered: ready, logged out, version, billing mode,
  and which provider the next worker would use. Spend comes from `.sgx/work.jsonl` in three buckets
  that are never summed — reported USD, subscription calls, unreported.
- **`sgx loop tasks <file|->`** — N tasks, a worktree each, one commit per accepted task. Overlap is
  `impact() ∩ cochangeOf()` over files: disjoint tasks run in parallel, overlapping ones in sequence
  with each worktree cut from the branch before it.
- **Guards.** Running a probe and running a worker are declared Jev actions: parameters checked, one
  idempotency claim per probe-per-epoch and per attempt-per-commit, a budget each, and a durable
  journal at `.sgx/journal.db`. State sent to a judge is redacted with jev's named redactors.
- **Evidence.** Every hunt and bisect appends to `.sgx/hunts.jsonl`; `--label` says what it actually
  was, and an accepted `sgx loop` fix labels its own hunt. `--stats` reports accuracy, the *measured*
  probe rates (which replace the documented guesses once there are enough observations) and the
  prior's calibration; `--tune` replays the recorded verdicts under a grid of thresholds.

### 11. CLI (`src/cli.ts`)

`sgx <command> [--root <dir>] [--json]`: `init`, `index`, `watch`, `find`, `search`,
`outline`, `show`, `edit`, `map`, `flavors`, `context`, `impact`, `hunt`, `loop`, `build`, `tests`, `check`, `verify-edit`, `docs`, `source`, `hotspots`,
`changes`, `note`, `stats`, `enrich`, `where`, `narrate`, `git`, `github`, `workspace`,
`project`, `repo`, `mcp`, `usage` (with `--by tool|agent|surface|session|repo|project`,
the last two under a wide scope), `improve`, `hook`, `guard`, `shims`, `trace`, `ui`, `demo`. `--root` defaults to
the nearest ancestor with `.git`, else the cwd. `sgx demo` indexes the
sgx repository itself (its own source and git history) and serves the UI on
`$PORT`.

`sgx edit <handle> --old <text> --new <text>` or `--body <text>` (`-` reads the value from stdin)
is the MCP `edit` tool for agents that reach sgx through the shell (docs/token-budget.md P3). `old`
has to occur exactly once inside the symbol or Markdown section, not the file; `body` replaces the
symbol with its doc comment. It refuses, writing nothing: a symbol whose body changed on disk since
it was indexed (the file is re-indexed first and the body hashes compared), an `old` that is missing
or ambiguous, a file outside the git worktree, and anything at all under `SGX_EDIT=0`. After writing
it re-indexes the file, runs `check --file` as the post-edit hook does, forgets the handle in the
session ledger (`--session`) so a later `show` sends the new body, and prints a short unified diff
plus the findings. Exit 1 on a refusal.

Scope flags select what a command runs over: `--repo <slug|project/slug|path>`,
`--project <slug>`, `--workspace <slug>`, `--all` (spelled `--all-repos` where a
command already defines `--all`, as `check` and `github` do). With none, the scope is the
repository containing the cwd and every command behaves exactly as it did before
workspaces existed. One repository always takes the single-repo code path; a wider
scope needs a command that implements federation (`index`, `find`, `stats`,
`hotspots`, `changes`, `impact`, `context`, `ui`), and the others say so rather
than quietly answering for one repository.

### 12. Workspaces, projects and repositories (`src/workspace/`)

A workspace holds projects; a project holds repositories. Every repository keeps
its own `.sgx/graph.db` — nothing about indexing, watching, resolution or the
ledger changes, and a repository works alone with no registry at all.

The registry is one SQLite database outside the repositories,
`$SGX_HOME/registry.db` (default `~/.sgx`), holding
`workspaces`, `projects`, `repos`, `repo_packages`, `links` and `meta`. It holds
no symbols: delete it and every repository still works. sgx never creates it as a
side effect of an ordinary single-repo run.

- `sgx workspace list|add|use|remove|show`, `sgx project list|add|remove`,
  `sgx repo list|add|scan|remove|link`. `repo scan <dir> --depth 3` registers
  every git checkout it finds, without descending into one.
- **Federation** merges per-repo answers; it never joins across SQLite files.
  `find` merges by score, `stats` totals per repo, `hotspots` and `changes` merge
  by score and epoch, `impact` adds the downstream repositories, and `context`
  splits the budget by how well each repository matches the task (each repo packs
  a small probe first, and the budget is shared in proportion to the probes' seed
  scores, so an unrelated repository costs nothing).
- **Cross-repo links.** A repository publishes the package names in its manifests
  (the `packages` table) and consumes the import sources that resolved to nothing
  inside it. A consumed source that equals, or is a subpath of, another
  repository's published name is a link, recorded with the importing files.
  Matching is exact — `@acme/ui` matches `@acme/ui/button` and never
  `@acme/ui-kit` — so there is no confidence to model. `sgx repo link` re-derives
  them.

### 13. GitHub, behind a provider (`src/github/`)

One interface, `GitHubProvider.fetch(ctx) → { repo, pulls, issues }`, with two
implementations: the live GraphQL API, and recorded responses replayed from disk.

- `ApiProvider` talks to `https://api.github.com/graphql` (or
  `https://<host>/api/graphql` for GitHub Enterprise, taken from the remote).
  One query returns a page of pull requests *with* their files, reviews, checks
  and labels; the REST equivalent is four calls per pull request. Each sync makes
  four passes, run together: every open pull request (complete — a stale open PR
  is exactly the one you forget about), a recent window of any state capped by
  `--limit`, and the same two for issues. Results are **upserted**, so repeated
  syncs accumulate rather than truncate. `files(first: 100)` is an API page;
  `changedFiles` carries the true count, so a larger pull request is reported as
  truncated instead of quietly analysed short.
- `FixtureProvider` replays `$SGX_GITHUB_FIXTURE`, else `<root>/.sgx/github.json`,
  and wins when that file exists. It is how the API mapping is tested without a
  network or a token, and how a demo is pinned.

**Tokens**: `$SGX_GITHUB_TOKEN`, `$GITHUB_TOKEN`, `$GH_TOKEN`, then
`gh auth token --hostname <host>`; first hit wins. The token is never written to
the database, never logged and never printed. The `User-Agent` is the literal
string `sgx`: no path, repository, user name or email goes into a header.

**The network boundary.** Only `syncGithub` reaches the network, and only from
`sgx github sync` (always) or a `github` read whose cache is empty or older than
15 minutes. Never during indexing, watching, the post-edit hook, `check`,
`context` or any other command. `--offline` and `SGX_OFFLINE=1` suppress it —
they block the API provider, not recorded responses, which are not a network
call. A failed sync keeps the cache and says what failed; it never empties the
tables on a transport error. Rate limits are read from every response, stored and
printed; `401`, `403` and `404` fail with one actionable line and no retry, while
`429` and `5xx` retry twice with backoff.

`sgx github sync|repo|prs|issues|pr <n>|review <n>`. The integration is deep where
it counts: `pr <n>` resolves the pull request's changed paths to symbols and
prints the same blast radius `sgx impact` gives — callers with confidence, tests
to run, co-change partners — plus the reviewers the file history suggests and the
downstream repositories from the registry. `review <n>` adds `check` findings
scoped to the changed files and exits 1 on an error finding. `check` itself gains
`warn open-pr`, so a file you are editing that an open pull request also changes
is reported before the merge, not after; it reads only the cache.

### 14. Semantic layer (`src/semantic/`)

The graph is syntactic, so "where is auth handled?" misses `SessionStore` and
`validateCredentials`. `sgx enrich` judges every eligible symbol into a concept
with a calibrated confidence, and the result is served from SQLite.

**Vocabulary.** 16 universal roles plus concepts derived from the repository —
its source directories, package names and detected flavors — deduplicated and
capped at 96. Hidden and non-product trees (`docs`, `test`, `.taste`) contribute
nothing. No text is generated, so there is nothing to hallucinate and the
vocabulary is reproducible from the graph (`sgx enrich --vocabulary`).

**Judging.** One request per symbol to TypeSafe's System One endpoint carries
three questions — concept (`choice`), public API (`noul`) and change risk
(`score`). The `choice` answer's probability distribution gives the whole ranking,
so the top five concepts are stored as ranked rows. Measured: ~250 ms per request,
1,694 symbols in 21 s at concurrency 16, ~2.3 M input tokens.

**The boundary.** The semantic layer reaches a model three ways and no others,
each config-gated or explicit, all blocked by `SGX_OFFLINE=1`:

1. jev judges symbols in `sgx enrich` — run by hand, or by `sgx index` and
   `sgx watch` in a background child under `"enrich": "auto"`;
2. jev routes a `where` question (CLI and MCP alike) whose lexical match is weak
   or empty, or any question under `--route`, once per question and vocabulary;
3. the narrator writes summaries on `sgx narrate`, or after an auto-enrichment
   pass under `"narrator": { "summaries": "auto" }`.

Every other query reads SQLite. Recorded answers — judgements and routes in
`.sgx/semantic.json`, summaries in `.sgx/narrator.json` — are not a network call
and are how the tests run. Enrichment is incremental by body hash, so only
symbols whose bodies changed are re-sent, and judgements for symbols that stopped
being eligible are pruned.

**Routing.** Routing is one `choice` over the stored vocabulary plus an explicit
"none of these" option: a `choice` question always picks something, so without
one the model must name a concept for a question about none of them. When that
option outranks every real concept, routing returns no concept and `where` falls
through to name search, saying the model found none. Answers are cached in
`route_cache`, keyed on the normalised question's hash and a fingerprint of the
vocabulary (names and criteria of the concepts in use), with the whole ranking
and the "none of these" probability — so an enrichment pass that changes the
vocabulary invalidates old routes, and one that only re-judges symbols does not.
`--route` forces the call and uses the same cache. Routing is skipped — and the
lexical answer returned unchanged — under `"route": "off"`, offline, with nothing
enriched, with no judge, or when the call fails. A routed answer is labelled
`concepts chosen by the model (<model>[, cached])`.

**Auto-enrichment.** `sgx enrich --auto` writes `"enrich": "auto"` into
`sgx.json`; `sgx index` and `sgx watch` then enrich pending symbols in a detached
background child (never the per-command freshness pass, which runs on every
short command), gated on a live judge and a pending count, one enricher per
repository via `.sgx/enrich.lock`, output appended to `.sgx/enrich.log`. A first
pass is real money, so it is off until a repository asks for it;
`sgx enrich --auto off` turns it back off.

**Two confidences.** A symbol line's percentage is the judge's confidence that the
*symbol* belongs to the concept; whether the *question* is about that concept is a
separate, uncalibrated lexical score. They are never merged. Every description word
unique to one concept scores the same, so the score cannot separate a good detail
match from a stray one — `sessions` and `session ledger resending bodies` both reach
`auth` at exactly 1.5. What separates them is coverage: a match is `strong` when it
hits the concept's own name, matches more than one word, or covers at least half the
question's topic words, and `weak` otherwise. Weak matches are still answered, but
routed when routing can run and otherwise labelled with the word count and pointed
at `--route`; a routed match is never weak.
Concept seeds in the packer take strong matches only.

**Precision pass.** `sgx enrich --edges` asks about the edges the graph already
admits it is unsure of: a name that resolved to several candidates (a `choice`
over them, so one is confirmed at 0.85 and the rest keep a trace rather than
vanishing), and `tests` edges, which are three-hop reachability and generously
wrong (a `noul` per candidate, twelve questions per request; below 0.3 the edge is
dropped). Verdicts are stored by handle in `edge_judgements`, so they survive
re-indexing and are re-applied after every pass. `sgx enrich --precision` reports
how much of the graph is still guessing.

**Vocabulary proposals.** `sgx enrich --propose [n]` prints materials for the
host agent — the vocabulary with its counts, the questions routing found no
concept for, symbols whose top concept is below 0.5, and every directory's
top-level names — and the format to answer in: unticked `- [ ] **name** —
criteria · evidence: paths` lines in `.sgx/concepts.suggest.md`. A person ticks;
`sgx enrich --accept [file]` copies ticked, well-formed proposals (one lowercase
or kebab-case word, not a base role, with criteria) into `sgx.json` `concepts`,
which `buildVocabulary` places after the base roles and before directory
concepts. Nothing is accepted automatically; sgx pays for no model call here.

**The narrator.** A second model beside the judge, for text the source does not
state (`src/semantic/narrator.ts`): Claude Haiku 4.5
(`claude-haiku-4-5-20251001`), thinking off, temperature 0, pinned — never changed
silently. Transports: the Messages API through the official SDK
(`$ANTHROPIC_API_KEY`, the default), or `"provider": "claude-cli"` for the local
`claude` CLI in print mode with no tools, settings, MCP servers or session file.
Every entry point checks config, then `SGX_OFFLINE`, then the cache, then calls
and stores model, date and source hash. The one job so far is **summaries**: one
sentence per concept in use and per directory with three or more code files,
written from up to 30 members' signatures and docs and three clipped bodies,
stored in `summaries` with the member-set hash (handles and body hashes). A
summary whose hash no longer matches is hidden, not served. `sgx context
--summaries` (and `packContext`'s `summaries` option, off by default) prepends the fresh summaries of their first seeds' directories and of a concept
the task names strongly, as `<subject>: <text> (generated: <model> <date>)`, paid
for out of the same budget. `"narrator": { "summaries": "off" | "ask" | "auto" }`,
default `off`; `sgx narrate [--estimate] [--status] [--limit n] [--force]
[--record fixture|<file>]`. Generated text is never an input to concept
judgements, edge precision or routing. Measured on this repository: 74 summaries,
139,247 input and 3,341 output tokens, $0.156, 54 s; at a fixed budget they did
not raise `eval:context` recall (48/68 either way), so per-symbol facts were not
built (docs/superpowers/plans/2026-09-21-second-model-proposal.md).

**Across a workspace.** Each repository judges its own symbols against its own
vocabulary, so `sgx where --all` answers from every repository and
`sgx where --all --shared` lists the concepts two or more of them share — the
relatedness no import records. Repositories with no semantic layer are named, not
silently skipped.

**Queries.** `sgx where`, `sgx find --concept`, MCP `where`, the `/concepts`
screen, and concept seeds in the context packer. All of them read SQLite, except
that `where` may spend its one cached routing call (above).
`sgx enrich --estimate` prices a pass before it runs, and the SessionStart hook
says when concepts have gone stale.
Assignments below 0.35 confidence are stored but not shown, a question matching no
concept says so rather than guessing, and an unenriched repository says that too.

### 15. Remote sources (`src/sources/`)

A source is an external thing the repository depends on: `sgx source add <uri>`
fetches it into `.sgx/sources/<name>/`, and the ordinary indexer runs over those
paths, so mirrored content gets symbols, handles, FTS and `documents` edges like
any file. `docs/remote-sources.md` is the design; the invariants are:

- **`files.source_id` marks mirrored rows, and worktree reconciliation ignores
  them.** The walker skips `.sgx/`, so a full or forced index never sees a
  mirrored file and must never conclude it was deleted. Only the sync that owns
  the source, which lists its paths, can remove one.
- **Network only in `sgx source add|sync`.** `check`, `context`, `find`, the MCP
  server and the hooks read the mirror. A failed sync keeps the previous
  snapshot, records the reason, and leaves the graph answering.
- **Refresh is opt-in, and bounded.** A TTL marks a source due; it schedules
  nothing. `sgx source sync --stale` fetches due sources, `--deadline <s>` bounds
  the whole run (a source whose turn never came is `skipped`), and `--quiet`
  prints nothing unless something changed or failed. Two installers of that
  command, both off by default: `sgx watch --sync-sources [--sync-every <dur>]`
  (15 minutes, 60-second deadline per tick) and `sgx init --sync-sources`, which
  adds one `SessionStart` hook running
  `sgx source sync --stale --quiet --deadline 10` to `.claude/settings.json`,
  `.codex/config.toml` and, since fx and opencode have no command hooks, the
  `AGENTS.md` block.
- **`.sgx/sources.toml` is the source of truth** and is committed; `sgx source
  sync` reconciles the graph with it before fetching, so adding or removing a
  source in a pull request is enough. `.sgx/.gitignore` keeps the manifest and
  ignores the mirror and the graph.
- **The manifest's `covers:` becomes `doc_meta`**, so a vendor reference governs
  code exactly as `docs/auth.md` does, and `stale-doc` fires when the code moves
  on. A mirrored file has no commits, so its fetch time stands in for the
  "document last moved" timestamp.
- **Trust.** Fetches send no identifying headers; redirects are pinned to the
  original host; bodies are capped at 2 MB and directories at 500 files; HTML and
  `git+` URIs are refused by name rather than half-supported. MCP results
  carrying mirrored text are prefixed with a notice naming the sources, and
  `context` excludes remote content unless `--remote`, where it may take at most
  25% of the budget.

## Performance targets

Measured by `bun run bench` on a generated synthetic TypeScript repo (~2,000
files, ~100k lines, cross-imports, classes, tests, in a temp dir) on an
M-series Mac. `bench --check` fails at 2× these (headroom for parallel load):

| measure | target |
| --- | --- |
| cold index | < 4 s |
| no-op refresh | < 150 ms |
| one-file edit → new epoch committed (p50) | < 25 ms |
| `find` / `outline` / `show` (p50) | < 5 ms |
| `impact` depth 3 (p50) | < 20 ms |
| `context` 4k budget (p50) | < 60 ms |
| post-edit hook, process start to exit | < 150 ms |

The spike measured tree-sitter TS parsing at ~9 MB/s on one thread in Bun
1.4, so parsing is not the bottleneck; inserts are. Use prepared statements,
one transaction per batch, and bulk inserts.

`bench` also reports bytes and est. tokens for: full file vs outline across
the repo; naive read (target file + its callers' files, whole) vs `context`
at 4k for 20 scripted targets; and a replayed 30-call agent session with and
without the ledger. These are estimates and are printed as such.

## Not in v0.1

Type-accurate resolution (LSP/SCIP), external package nodes, embeddings,
remote/team servers, auth on the UI (it binds 127.0.0.1 only). What reaches
the network: the GitHub sync, remote sources, and the semantic layer's two models
(§14 lists the three ways in). Each is explicit or config-gated and all are
stopped by `SGX_OFFLINE=1`. Cross-repo resolution is
package-name based, not type-accurate — sgx says which repository imports the
package, not which symbol in it resolves where.
