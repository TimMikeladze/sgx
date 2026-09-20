# sgx v0.1 — a live code knowledge graph for agents and people

sgx indexes a repository into a SQLite graph (files, symbols, calls,
imports, tests, git history) and keeps it current while the code changes. It
answers the questions an agent spends most of its tokens on — *where is it,
what does it look like, who uses it, what breaks if I change it, what changed
since I last looked* — in the fewest tokens that still carry the answer. The
same graph drives a local web UI for people.

One Bun package. `bun:sqlite` store. Tree-sitter (WASM) parsing. A CLI, an MCP
server, Claude Code hooks and a web UI, all over one core library.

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
- `edges(src, dst, kind, confidence, line)` with kinds `calls`, `references`,
  `imports`, `extends`, `implements`, `tests`. Indexed on `(src, kind)` and
  `(dst, kind)`.
- `cochange(file_a, file_b, count, support)` and `churn(file_id, commits,
  commits_90d, last_commit_ts, authors)` from git history.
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
  on top. Files over 1 MB and binary files are skipped.
- **Freshness:** mtime + size fast path, then `Bun.hash` of the content; an
  unchanged hash is a no-op. Each batch of changes commits in one
  transaction and bumps the epoch once.
- **Resolution** (per ref, best first; confidence in brackets):
  1. import binding followed to its source module and export [1.0]
     (TS: relative paths, index files, extensions, `tsconfig.json`
     `paths`/`baseUrl`; Python: package-relative and repo-absolute modules;
     Go: `go.mod` module prefix → package directory);
  2. same-file or same-class definition [0.9];
  3. unique name match in the repo [0.5];
  4. ambiguous name match, one edge per candidate up to 5 [0.2].
  Member calls (`x.foo()`) with an unknown receiver use rules 3–4 on `foo`.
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
- **Git mining** (`src/git/`): one `git log --name-only` pass (last 2,000
  commits, merges skipped, commits touching more than 50 files skipped for
  co-change) gives churn and co-change. Co-change pairs need ≥ 3 shared
  commits; `support = shared / min(commits_a, commits_b)`. Re-mined when HEAD
  moves, never on every edit.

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
   `workingSet`, symbols in files changed in the git working tree; and the
   symbols the task's words match. Seed weights: explicit 1.0, working set 0.6,
   words 0.4 × score / best score.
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
  - `info untested` — a changed exported symbol no test reaches;
  - `info dead-export` (`--all` only) — exported, no inbound edges, not an
    entry point or test.
  HEAD's version of a changed file is parsed from `git show HEAD:<path>` in
  memory, never written to the index. Exit 1 when any `error`, else 0.
- `hotspots [--limit 20]`: score = normalised churn_90d × complexity ×
  log(1 + fan-in); one line per file with the three factors.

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
- Subscribers: SSE `/api/events` for the UI (`{epoch, changed: n}`), and the
  MCP server's per-session cursor.

### 8. MCP server (`src/mcp/`)

`sgx mcp [--root <dir>]`, stdio, `@modelcontextprotocol/sdk`. Few tools
with short descriptions, because tool schemas are paid on every turn;
`sgx mcp --schema-cost` prints their total size in bytes and ~tokens.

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
| `note` | `handle`, `text` | the note as stored |

Every response ends with `· epoch N`. Ledger rules: a body already sent to
this session at the same `body_hash` renders as
`@k3f9a login ≡ unchanged since sent (epoch 38)`; `fresh: true` bypasses it;
the ledger is keyed by server process (one per Claude Code session) and is
cleared when a `ledger_resets` row newer than the session's entries appears.

### 9. Claude Code integration (`src/claude/`)

- `sgx hook session-start` (SessionStart, all sources): prints the repo map
  at ≤ 1,500 tokens (est.) plus open `error` findings. On source `compact` it
  also writes a `ledger_resets` row, because compaction dropped what the
  ledger thinks the agent holds.
- `sgx hook post-edit` (PostToolUse, matcher `Edit|Write|MultiEdit`): reads
  the hook JSON from stdin, re-indexes the edited file, runs
  `check --file <path>`, and when there are findings prints
  `{"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "<findings>"}}`.
  Prints nothing when clean. Must finish in < 150 ms on a 2k-file repo.
- `sgx init [--claude]`: creates `.sgx/`, runs the first index. With
  `--claude`, merges (never overwrites) a `sgx` server into `.mcp.json` and
  the two hooks into `.claude/settings.json`, using the absolute path of the
  running binary, and prints exactly what it changed.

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

### 11. CLI (`src/cli.ts`)

`sgx <command> [--root <dir>] [--json]`: `init`, `index`, `watch`, `find`,
`outline`, `show`, `map`, `flavors`, `context`, `impact`, `tests`, `check`, `hotspots`,
`changes`, `note`, `stats`, `mcp`, `hook`, `ui`, `demo`. `--root` defaults to
the nearest ancestor with `.git`, else the cwd. `sgx demo` indexes the
sgx repository itself (its own source and git history) and serves the UI on
`$PORT`.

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

Type-accurate resolution (LSP/SCIP), languages beyond TS/JS/Python/Go (Rust
grammar ships but has no extractor yet), external package nodes, embeddings
or any network call, multi-repo graphs, remote/team servers, auth on the UI
(it binds 127.0.0.1 only).
