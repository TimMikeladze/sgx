# sgx

A live code knowledge graph for coding agents and the people working beside them.
Index a repository once, then ask for symbols, compact outlines, budgeted context,
callers, tests and edit-time checks. A CLI, MCP server, Claude Code hooks and a
local web UI share one SQLite graph. No external service or runtime network calls
are needed; the UI uses loopback HTTP and SSE.

## Install and start

Requires Bun 1.4+ and git. From this checkout:

```sh
bun install
bun run build                 # standalone binary: dist/sgx, with WASM, workers and UI embedded
bun link                      # registers sgx -> src/cli.ts; requires this checkout and Bun
cd /path/to/your/repository
sgx init --claude              # index and merge repository-local Claude Code configuration
sgx find login
sgx ui
```

Use the absolute path to `dist/sgx` instead of `sgx` to run the compiled binary.
The package name is `sgx.sh`; the executable is `sgx`. This private package is
installed from source, not from a published registry release. `init` creates
`.sgx/graph.db` and `.sgx/.gitignore`; it does not edit your root `.gitignore`.
`--claude` keeps existing MCP servers and hooks, adding only missing sgx entries.
It rejects configuration paths that resolve outside the repository.

## CLI reference

All commands accept `--root <dir>` and `--json`. The default root is the nearest
ancestor containing `.git`, otherwise the working directory. Read commands refresh
the index first; `--no-refresh` skips that pass. `--help` lists commands and
`--version` reports the version. Watch/UI use JSON readiness/events; MCP always
speaks the MCP protocol and hooks retain their Claude Code output contract.

These samples were captured from the compiled binary on 2026-09-19 in a temporary
copy of `test/fixtures/mini` with git history. Paths, ports and timings are the
actual run's values; handles remain stable across body edits. Where described as
an excerpt, lines were omitted without rewriting the shown output. All `~` token
counts are estimates at roughly four characters per token.

### init, index, watch, stats

`init [--claude]` creates the graph and runs its first index:

```text
$ sgx init --claude
initialised .sgx/ in /var/folders/k3/bvwcdygn053bktwwbzm9c8vc0000gn/T/sgx-mini-HIiPLr · indexed 23 of 23 files (+23 ~0 -0) · 23 files · 44 symbols · 68 edges · epoch 1 · 66 ms · history mined
.mcp.json: added mcpServers.sgx → /Users/tim/workspace/sgx/dist/sgx mcp
.claude/settings.json: added hooks.SessionStart → /Users/tim/workspace/sgx/dist/sgx hook session-start
.claude/settings.json: added hooks.PostToolUse (Edit|Write|MultiEdit) → /Users/tim/workspace/sgx/dist/sgx hook post-edit
```

`index [--force]` refreshes changed files; `--force` reparses everything. `stats` reports graph size, resolution confidence and timings.

```text
$ sgx index
indexed 2 of 25 files (+2 ~0 -0) · 25 files · 52 symbols · 68 edges · epoch 2 · 18 ms
```

```text
$ sgx stats
epoch 2 · 25 files · 293 lines · 52 symbols · 68 edges · 82 refs
languages  typescript 9 · json 5 · python 4 · go 3 · javascript 1 · markdown 1 · other 1 · tsx 1
symbols    function 17 · key 16 · method 6 · interface 5 · class 2 · const 2 · enum 1 · section 1 · struct 1 · type 1
edges      calls 21 · imports 20 · tests 15 · references 12
confidence 44 at 1.0 · 15 at 0.9 · 9 at 0.5 · 0 at 0.2
git        HEAD 388aa7f · 23 files with history · 1 co-change pairs
last index 18 ms (parse 1 ms) · 2 of 25 files parsed · +2 ~0 -0 · epoch 2
```

`watch` keeps indexing until Ctrl-C. Edits are debounced into one epoch; failed batches retry with capped backoff. Startup from this run:

```text
$ sgx watch
watching /var/folders/k3/bvwcdygn053bktwwbzm9c8vc0000gn/T/sgx-mini-HIiPLr · up to date · 25 files · 52 symbols · 68 edges · epoch 3 · 14 ms
```

### find, outline, show, map, flavors, context

`find <query> [--limit 20] [--kind <kind>]` searches names, paths and docs,
boosting exact and prefix names before applying the result limit.

```text
$ sgx find login --limit 3
@twtp1 fn    login(user: User, opts: LoginOpts = {}): Session   src/auth/login.ts:17
@89nj2 iface interface LoginOpts                                src/auth/types.ts:6
@jwcqd fn    testLogin(): void                                  tests/login.ts:3
```

`outline <file|dir>` prints signatures, handles and anchored notes, eliding bodies:

```text
$ sgx outline src/auth/store.ts
src/auth/store.ts · 23 lines · outline ~53 tok (full ~112)
@atvdc export class SessionStore {
  @rtj1r get(id: string): Session | undefined { … 3 lines }
  @f5zfk set(session: Session): void { … 3 lines }
  @8czjn clear(): void { … 3 lines }
}
@hwz8t export const store
```

`show <handle|path#qualname|unique-name>... [--level 0-3] [--lines]`
uses the fidelity ladder: L0 location/name, L1 signature, L2 documentation and
member outline, L3 full source (default). `--lines` adds source line numbers.
Use `--session <id>` to deduplicate L3 bodies across CLI calls and `--fresh` to
resend them. Without a session, CLI output is self-contained.

```text
$ sgx show validate --level 1
@f0daw fn validate(user: User): boolean  src/auth/login.ts:9
```

`map [--budget 1500]` ranks central exported symbols and entry points. First lines of a 200-token-estimate map:

```text
$ sgx map --budget 200
repo map · ~193/200 tok · 25 files · 12 symbols · epoch 2

entry: go/cmd/main.go · py/app/service.py · src/cli.ts

go/greeter/ (1 file)
  @bpayd type Greeter struct  greeter.go:4
  @b32tr fn New() *Greeter  greeter.go:14

```

`flavors [--evidence]` lists detected ecosystems by package. The small mini fixture has none:

```text
$ sgx flavors
no flavors detected
```

`context "<task>" [--budget 4000] [--working-set] [--session <id>]` packs
code into an estimated token budget. Explicit handles, paths, identifier terms
and optionally the git working set seed personalized PageRank. The strongest
seeds receive source before remaining space goes to neighbours. Generic/common
terms carry less weight. Symbols are grouped by path and line; the footer lists
what was dropped. Output is deterministic for the same graph, sources and ledger.
`bun run eval:context` runs the relevance evaluation set.

```text
$ sgx context login --budget 200
context · ~197/200 tok · 7 symbols in 3 files · epoch 2

src/auth/login.ts
@f0daw fn validate  :9
@twtp1 fn login  :14-25
/**
 * Log a user in and remember the session.
 */
export function login(user: User, opts: LoginOpts = {}): Session {
  if (!validate(user)) {
    throw new Error("invalid user");
  }
  const token = `${formatName(user.name)}-${opts.remember ? "long" : "short"}`;
  const session: Session = { token, user };
  store.set(session);
  return session;
}
@5kx7a fn logout  :27

src/auth/types.ts
@rxqer iface User  :1
@89nj2 iface LoginOpts  :6-8
export interface LoginOpts {
  remember?: boolean;
}
@sn2v2 iface Session  :10

tests/login.ts
@jwcqd export function testLogin(): void { … 5 lines }

not shown (12): @atvdc 0.32 · @b0q5q 0.29 · … — expand: sgx show <handle>
```

### impact, tests, check, hotspots

`impact <target|--diff> [--depth 3]` combines static callers/importers, tests
and git co-change evidence. Inferred relationships print `~`; syntactic
resolution is not a complete, type-checked call graph.

```text
$ sgx impact login --depth 1
impact @twtp1 login · src/auth/login.ts:17
2 callers in 3 files · 1 test · 1 co-change partner
direct:
  @jb7pz module src/cli.ts:1  imports
  @eqdyv function main  src/cli.ts:3  calls
  @2pnq2 module src/index.ts:1  imports
  @kd19m module tests/login.ts:1  imports
  @jwcqd function testLogin  tests/login.ts:3  calls
tests:
  tests/login.ts
co-change:
  src/auth/store.ts  support 1.00 (4 commits)
```

`tests <target|--diff>` prints one test path per line. For example, `sgx tests --diff | xargs bun test` selects tests reachable from a working diff.

```text
$ sgx tests login
tests/login.ts
```

`check [--diff|--file <path>|--all]` reports removed exports, stale callers
of changed signatures, cycles, architecture-rule violations, untested changes
and (with `--all`) dead exports. It exits 1 for errors, 0 for warnings/info.
The first line from the fixture's `--all` report:

```text
$ sgx check --all
warn cycle src/core/a.ts import cycle src/core/a.ts -> src/core/b.ts -> src/core/a.ts
```

Architecture rules and file/test globs live in repository-local `sgx.json`:

```json
{
  "exclude": ["generated/**"],
  "tests": ["tests/**", "**/*.test.ts"],
  "rules": [{"name": "core-no-ui", "from": "src/core/**", "to": "src/ui/**"}]
}
```

`hotspots [--limit 20]` ranks normalized 90-day churn × complexity × log(1 +
fan-in). This fixture's January commits are outside the run's 90-day window,
so its scores are zero:

```text
$ sgx hotspots --limit 3
0.00  src/auth/login.ts      churn 0 in 90d (4 total) · complexity 6 · fan-in 2
0.00  .claude/settings.json  churn 0 in 90d (0 total) · complexity 5 · fan-in 0
0.00  go/greeter/greeter.go  churn 0 in 90d (1 total) · complexity 5 · fan-in 1
```

### changes and note

`changes [--since <epoch>] [--limit 500]` prints committed symbol changes.
When truncated, text and JSON report omitted rows and text gives a larger-limit
command. After adding a parameter to `login`:

```text
$ sgx changes --since 2
changes since epoch 2 · 1 symbol change in 1 file · epoch 3
M sig  @twtp1 login(user: User, opts: LoginOpts = {}): Session → login(user: User, opts: LoginOpts = {}, required: boolean): Session  src/auth/login.ts:17
```

`note add <ref> <text> [--author <name>]`, `note list [<ref>]`, and
`note rm <id>` manage anchored notes. Notes become stale after body edits;
list without a ref also shows notes whose symbol no longer resolves. Put global
flags before `--` to preserve flag-like note text, for example
`sgx note add login -- --json is an argument, not an output mode`.

```text
$ sgx note add login "Retries twice on 503" --author developer
#1 @twtp1 login  src/auth/login.ts:17: Retries twice on 503
```

```text
$ sgx note list login
#1 @twtp1 login  src/auth/login.ts:17: Retries twice on 503
```

```text
$ sgx note rm 1
removed note #1
```

`status` is a hidden alias for `stats`. The developer-only `parse <files...>` command exposes parser records; it is outside the public command contract.

## Language support

sgx deeply indexes TypeScript/TSX, JavaScript/JSX, Python, Go, Rust, C#,
Java, PHP, and Ruby. It also builds compact structural outlines for Lua,
Racket, Markdown, JSON, YAML, HTML/HTMX, CSS, and GraphQL (`.graphql`/`.gql`). Local imports, module paths,
document links, resources, and schema references become graph edges where
their repository targets can be resolved. Other files remain searchable by
path and participate in churn and co-change analysis.

Extension mappings and display metadata live in
`src/parse/language-meta.ts`; parser implementations live behind the registry
in `src/parse/registry.ts`.

## Ecosystem flavors

sgx detects package-scoped framework and ecosystem flavors independently of
language parsing: React, Next.js, Vite, Svelte, SvelteKit, FastAPI, GraphQL,
and HTMX. A package can have several flavors at once, and monorepo packages
are reported separately. Detection combines dependencies, config files, file
conventions, imports, and syntax evidence; every result retains confidence,
version, traits, and its supporting evidence.

Next.js enrichment recognizes App and Pages Router files, route handlers,
layouts, modern `proxy` files, and backward-compatible `middleware` files.
FastAPI routes, GraphQL declarations and operations, and HTMX endpoint
references are added to the same symbol graph. Add simple detectors in
`src/flavors/registry.ts`; richer graph adapters live in `src/flavors/`.

## MCP: agent tools and schema cost

Run `sgx mcp --root /path/to/repo` as a stdio MCP server. It starts a watcher;
stdout contains only protocol messages. Any MCP client can use:

```json
{
  "mcpServers": {
    "sgx": {"command": "/absolute/path/to/dist/sgx", "args": ["mcp", "--root", "/path/to/repo"]}
  }
}
```

The original eight text tools are preserved. Framework flavors add one text tool,
and Jev adds two structured lookup tools, for **11 current tools**:

| Tool | Inputs | Result |
| --- | --- | --- |
| `find` | `query`, `limit=20` (1–200) | L1 symbol lines |
| `outline` | `path` | File/directory skeleton |
| `show` | `handles[]`, `fresh=false` | L3 source with session deduplication |
| `context` | `task`, `budget=4000` (200–50000), `working_set=false` | Packed text, estimates and dropped handles |
| `impact` | `target` or `diff=true`, `depth=3` (1–6) | Callers, tests and co-change |
| `changes` | none | Feed since this session's last call |
| `check` | `scope="diff"`, `"all"`, or a path | Guard findings |
| `note` | `handle`, `text` | Stored anchored note |
| `flavors` | `evidence=false` | Ecosystems by package |
| `lookup_candidates` | `query`, `kind`, `limit`, `budget`, `expand` | Structured versioned candidates and provenance |
| `lookup_materialize` | `expected`, `handle`, `budget` | Source for the selected snapshot, or stale result |

`sgx mcp --schema-cost` measures the actual SDK `tools/list` response. JSON
array punctuation is included in the total; estimates are not tokenizer counts.

```text
$ sgx mcp --schema-cost
sgx mcp schema · 11 tools · 4,309 bytes · ~1,078 tok (est.)
lookup_candidates     532 B  ~133 tok
lookup_materialize    697 B  ~175 tok
find                  360 B  ~90 tok
flavors               301 B  ~76 tok
outline               291 B  ~73 tok
show                  403 B  ~101 tok
context               422 B  ~106 tok
impact                404 B  ~101 tok
changes               224 B  ~56 tok
check                 310 B  ~78 tok
note                  353 B  ~89 tok
```

Text-tool responses end with `· epoch N`. `show` and `context` remember sent
body hashes for this server session: unchanged source becomes a one-line
`≡ unchanged since sent` reference; changed bodies are resent and marked changed.
`show`'s `fresh=true` bypasses deduplication. Compaction resets the ledger.
Separate clients/server processes have separate ledgers.

## Structured lookup for Jev loops

`sgx mcp --root <worktree>` also exposes `lookup_candidates` and
`lookup_materialize`. These read-only tools return version 1 JSON in both
`structuredContent` and the text content, without an epoch footer. Existing
agent tools keep their text formats.

Candidates accept `query`, `kind` (`symbol` or `concept`), `limit` (0–32),
`budget` (1–50000 estimated tokens), and `expand`. A zero limit refreshes and
returns provenance only. Exact symbols preserve ambiguity; concept lookup
uses indexed terms and graph ranking, and may not find unrelated synonyms.
Materialization accepts the returned `expected` snapshot, a selected `handle`,
and `budget`. A changed generation or epoch returns `status: "stale"`.

Every result includes the canonical worktree root, generation, epoch, parser
coverage, source hashes, and truncation information. Source buffers are
checked against their indexed hashes. Lookup refresh hashes every indexed file,
including files whose size and mtime are unchanged, so new competing symbols
invalidate previous mappings. Results are self-contained across
sessions; these tools never suppress a body because another agent saw it.
Candidate evidence budgets include serialized candidate metadata; output
budgets apply to rendered source text. Cold indexing and freshness scans
still cost time: this interface does not promise constant-time search.

## Claude Code hooks

`sgx init --claude` merges `.mcp.json` and `.claude/settings.json` in the
indexed repository, using the absolute running binary path (or Bun plus the
source entry). Existing entries survive; running it again is idempotent. No
home-directory Claude configuration is written.

- `sgx hook session-start` is installed for `SessionStart` from every source.
  It emits the repo map at ≤1,500 estimated tokens plus open errors. On
  `source: "compact"`, it resets the ledger because the previous bodies were
  removed from the model's context.
- `sgx hook post-edit` is installed for `PostToolUse` with matcher
  `Edit|Write|MultiEdit`. It reads hook JSON on stdin, reindexes the given file,
  checks it against HEAD, and prints nothing when clean. Paths outside the
  indexed repository are ignored.

First lines of the session-start output:

```text
$ sgx hook session-start
repo map · ~363/1,500 tok · 25 files · 25 symbols · epoch 2

entry: go/cmd/main.go · py/app/service.py · src/cli.ts
```

After the signature edit above, post-edit received
`{"tool_name":"Edit","tool_input":{"file_path":"<fixture>/src/auth/login.ts"}}`
on stdin and produced this real response:

```text
$ sgx hook post-edit
{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"sgx check src/auth/login.ts\nwarn signature-changed src/auth/login.ts:17 @twtp1 login: signature changed (was login(user: User, opts: LoginOpts = {}): Session; now login(user: User, opts: LoginOpts = {}, required: boolean): Session); 2 call sites in unchanged files: src/cli.ts:5, tests/login.ts:4\n0 errors · 1 warning · 0 info"}}
```

## Web UI: ui and demo

`sgx ui [--root <dir>] [--port <n>]` indexes, watches and serves the current
repository. Port precedence is `--port`, then `$PORT`, then 4817, with fallback
to the next free port. `--port 0` lets the OS choose. It binds only 127.0.0.1.
The compiled binary embeds the UI; `bun run dev` runs from source with HMR.
A bounded fixture test captured:

```text
$ sgx ui --port 0
sgx ui · /var/folders/k3/bvwcdygn053bktwwbzm9c8vc0000gn/T/sgx-mini-HIiPLr · epoch 3
listening on http://127.0.0.1:52232
```

`sgx demo` indexes sgx's own checkout and serves those results. From this
checkout, `bun run demo` builds first if the binary is absent and honours `$PORT`.
Rebuild explicitly after source edits when a binary already exists.
`sgx demo --root /path/to/sgx --port 4817` can locate the checkout explicitly.
The command's real help entry is:

```text
  demo      index sgx's own repository and serve the UI on $PORT
```

| Screen | What it does |
| --- | --- |
| `/` | Counts, languages, package flavors/framework symbols, confidence, epoch/history, findings, ledger savings and live feed |
| `/search?q=context` | Instant symbol search with links to symbols and files |
| `/symbol/:handle` | Signature/docs, L0–L3 text and estimates, editable anchored notes, source, callers/callees with confidence, tests and co-change |
| `/file/*` | File outline and source ladder, symbol links, imports/importers, tests and notes |
| `/graph` | Bounded Cosmos.gl symbol graph; seed, depth, limit and relationship filters in the URL; selection shows visible neighbours and file links |
| `/flow` | xyflow lenses over the same graph: an architecture map of module containers with imports and cycles, and a feature-flow pipeline staged from entry points; lens, expansion, seed and depth in the URL |
| `/modules` | Directory dependency matrix; rows depend on columns, cycles highlighted, click a count to see contributing edges |
| `/hotspots` | TanStack scatter chart and table; churn versus square-root complexity, square-root fan-in radius, directory colors and filters |
| `/context` | Task and budget (200–64,000 estimated tokens), exact agent-facing output, budget usage and dropped candidates |

All pages refetch on SSE epoch events. The sidebar offers Auto/Light/Dark;
mobile navigation becomes a horizontal strip. `/` opens search; `⌘K` focuses
the jump box, and `g` followed by a navigation hint changes screens.
Hotspot bubbles can spread horizontally up to 0.32 commits to separate overlaps;
tooltips and the table retain exact values.

The typed UI client calls local `/api/*` endpoints for `stats`, `overview`,
`feed`, `changes`, `search`/`find`, `symbol/:handle`, `file?path=`, `graph`,
`flow`, `modules`, `hotspots`, `context`, `impact`, `check`, and `notes`. SSE uses
`/api/events`. Request paths cannot escape the repository; notes render as text.

`/flow` loads `@xyflow/react` and `elkjs` only when the screen is opened, so no
other screen pays for them; they add 5.1 MB to `dist/sgx` (77.3 MB to 82.4 MB,
measured on this checkout). The architecture lens groups directories with the
same two-level rule as `/modules`, so the two screens always agree. The feature
lens takes framework routes as its entry points where a repository has them and
otherwise falls back to source roots: exported callables that call something and
that no other file reaches.

## End-to-end checks and benchmark

`bun run e2e` builds `dist/sgx` if missing, then drives that binary in temporary
copies of the fixtures with isolated git history. Each step prints `PASS`:
init with Claude integration, index, find, outline, show, context, impact,
tests, a signature-change guard, post-edit hook JSON, an edit under watch and
its persisted feed, MCP initialize/list/call (including the structured lookup
tool registrations), UI `/api/stats` on an OS-assigned port, and flavor
regressions. Children have bounded waits and are stopped before temp repos
are removed. Rebuild first when changing application code; an existing binary
is used as-is. On macOS, run watcher checks in an environment that permits
filesystem events; a sandbox that suppresses those events causes timeouts.

`bun run bench` generates a deterministic temporary git repo with 2,000 source
files and 100,000 lines: 1,600 TypeScript, 200 Python, 200 Go, including 160
TypeScript test files, classes and cross-file calls. It also indexes `go.mod`.
`bun run bench --check` exits nonzero if any latency reaches twice the spec's
target. Core queries run over one opened graph handle; the hook uses the
compiled binary and includes process startup. Single-file timings include
writing the edit and committing the new epoch, without the watch debounce.
Repeated measurements report p50 without discarding warmup samples. Cold
indexing includes graph creation, parsing, insertion, resolution and git mining,
with a fresh database (not a flushed OS disk cache).

Run the complete command checks in order:

```sh
bun run typecheck
bun test
bun run build
bun run e2e
bun run bench --check
```

Real run, 2026-09-19; machine, runtime and all measurements below are copied
from `bun run bench --check`:

```text
machine: Tims-MacBook-Pro-2.local · Apple M5 Pro · darwin/arm64 · Bun 1.4.2
corpus: 2,000 source files · 100,000 lines · TS 1,600 / Python 200 / Go 200 · 160 TS test files · cross-file calls and classes
timings: core library over one graph handle; cold includes parsing, inserts, resolution and git; hook includes binary startup; no warmup samples discarded
cold index: 535.86 ms · target 4000 ms · check < 8000 ms PASS
graph: 2001 files · 5200 symbols · 5500 edges
no-op refresh: 42.13 ms p50 (n=21) · target 150 ms · check < 300 ms PASS
one-file edit → committed epoch: 28.18 ms p50 (n=21) · target 25 ms · check < 50 ms PASS
find: 0.18 ms p50 (n=21) · target 5 ms · check < 10 ms PASS
outline: 0.05 ms p50 (n=21) · target 5 ms · check < 10 ms PASS
show: 0.03 ms p50 (n=21) · target 5 ms · check < 10 ms PASS
impact depth 3: 0.11 ms p50 (n=21) · target 20 ms · check < 40 ms PASS
context 4k: 1.67 ms p50 (n=21) · target 60 ms · check < 120 ms PASS
full files vs outlines (entire corpus): 3637333 → 398650 bytes · saved 3238683 bytes (89.0%) · estimated tokens 910381 → 97890 (~4 chars/token)
naive target + callers vs context (20 targets, depth 3, 4k budget): 145331 → 150653 bytes · saved -5322 bytes (-3.7%) · estimated tokens 36337 → 37393 (~4 chars/token)
30-call show replay (10 targets, one body edit), without vs with ledger: 18933 → 7945 bytes · saved 10988 bytes (58.0%) · estimated tokens 4749 → 1988 (~4 chars/token)
post-edit hook process start → exit: 164.22 ms p50 (n=9) · target 150 ms · check < 300 ms PASS
```

Token counts are estimates (~4 characters/token). On this synthetic corpus,
outlines save 89.0% of bytes and the replayed ledger saves 58.0%. The 4k context
pack is 3.7% larger than the naive caller-file read: it includes additional
related context, so savings are not guaranteed. Incremental and post-edit-hook
latencies pass the 2× acceptance gate but exceed nominal targets on this run.

## Boundaries and spec reconciliation

Not in v0.1: type-accurate LSP/SCIP resolution, external-package nodes,
embeddings, network-backed analysis, multi-repo graphs, hosted/team servers,
or UI authentication. The UI is local only. Unknown languages remain file nodes;
structural extractors do not imply deep semantic analysis. Edges are syntactic
with explicit confidence, and false positives/negatives remain possible.

Session-ledger rows and savings counters currently have no automatic retention
policy. Handles lengthen on hash collisions; in that rare case allocation can
depend on insertion order. Renames/moves create new handles. A parser-engine
failure retains the previous graph until a successful retry rather than deleting
known symbols.

The current contract is [docs/spec.md](docs/spec.md). Its final exclusion paragraph
still says languages beyond TS/JS/Python/Go are absent and Rust has no extractor;
that conflicts with its updated §2 and the shipped parsers. The language list
above documents the implementation. The older task wording asks for eight MCP
tools; current §8 adds `flavors`, and the shipped Jev interface adds two more.
Go same-package cross-file calls resolve at 0.9, extending §3's literal
same-file/same-class rule to Go's package scope. These differences are reported
explicitly; the completion pass preserves the newer capabilities.

Spec section ownership: T1 §1; T2 §2; T3 §3; T4 §§4–5; T5 §6;
T6 §7; T7 §§8–9; T10 §10; T14 §11; T13 the benchmark. T8/T9 supply
visual designs, T11/T12 complete the UI screens, and T15 refines §5 relevance.
T14's acceptance covers the CLI audit and integration/documentation checks.
