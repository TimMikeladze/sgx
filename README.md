# sgx

A live code knowledge graph for coding agents and the people working beside them.
The Bun package and planned home are `sgx.sh`.
See [docs/spec.md](docs/spec.md) for the v0.1 contract.

## Quick start

```
bun install
bun run build          # dist/sgx
./dist/sgx --version # 0.1.0
```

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

```
$ sgx flavors
. · Next.js 15 [app-router] · React 19 · GraphQL [schema]
$ sgx flavors --evidence
```

Next.js enrichment recognizes App and Pages Router files, route handlers,
layouts, modern `proxy` files, and backward-compatible `middleware` files.
FastAPI routes, GraphQL declarations and operations, and HTMX endpoint
references are added to the same symbol graph. Add simple detectors in
`src/flavors/registry.ts`; richer graph adapters live in `src/flavors/`.

## Reading code cheaply: outline, show, map, context

Output is text in the formats of spec §4: deterministic (byte-identical for the same epoch), no
timestamps, token counts are estimates (~4 characters per token) and always printed with `~`.
Every command also takes `--json`. Samples below are real output on the test fixture.

```
$ sgx outline src/auth/store.ts
src/auth/store.ts · 23 lines · outline ~53 tok (full ~112)
@atvdc export class SessionStore {
  @rtj1r get(id: string): Session | undefined { … 3 lines }
  @f5zfk set(session: Session): void { … 3 lines }
  @8czjn clear(): void { … 3 lines }
}
@hwz8t export const store
```

`sgx outline <file|dir>` prints the skeleton with a handle per symbol; notes show under their symbol
(`note: …`, or `note ~stale: …` once the body changed).

`sgx show <handle|path#name|name>... [--level 0-3] [--lines]` renders symbols on the fidelity ladder
(default L3, the source with its doc comment):

```
$ sgx show validate --level 0
@f0daw fn validate  src/auth/login.ts:9
$ sgx show validate --level 1
@f0daw fn validate(user: User): boolean  src/auth/login.ts:9
```

`sgx map [--budget 1500]` is the repo map (compact flavor/framework summary,
entry points, then the top directories with their most central exported symbols
at L1, by global PageRank), built for SessionStart injection.

`sgx context "<task>" [--budget 4000] [--working-set]` packs the relevant subgraph: seeds from handles,
`path#name`, file paths and the task's words (split into identifier terms, weighted by how rare each is in
the repo, so `handle` or `data` count little) and the git working tree with `--working-set`, personalized
PageRank, then depth before breadth: the best seeds go to their source first, the rest of the budget goes
to neighbours by score per estimated token (`bun run eval:context` measures this):

```
$ sgx context @twtp1 --budget 60
context · ~46/60 tok · 2 symbols in 2 files · epoch 1

src/auth/login.ts
@twtp1 fn login(user: User, opts: LoginOpts = {}): Session  :17

src/auth/types.ts
@rxqer interface User  :1
```

Raise the budget and the same seed moves up the ladder to its source (L3) while neighbours get L1-L2; what
did not fit is listed in a footer (`not shown (N): @handle score …`) so it can be expanded with `sgx show`.

## The web UI: `sgx ui` and `sgx demo`

```
$ sgx ui [--root <dir>] [--port <n>]
sgx ui · /path/to/repo · epoch 12
listening on http://127.0.0.1:4817
```

`sgx ui` indexes the repository, starts a watcher and serves the UI on `127.0.0.1` only (port from `--port`,
else `$PORT`, else 4817; a busy port falls through to the next). `sgx demo` does the same for sgx's own
repository (`bun run demo`). The compiled binary embeds the app; from source, `bun run dev` serves it with HMR.

- `/` overview: counts, index activity, languages, edge confidence, tokens per fidelity level (sampled
  estimates), findings, hotspots, and the live change feed with the ledger's savings. Every page refetches on each
  SSE epoch event (`/api/events`).
- `/graph` is an interactive Cosmos.gl symbol graph. Filter relationship kinds, choose depth and symbol limits,
  focus a symbol by handle/name/path, and open the selected symbol or source file. Its URL preserves the view.
- `/search?q=` instant symbol search. Symbol and file details are also available.
- `/modules` shows a directory dependency matrix: rows import columns, cycle edges are highlighted,
  and selecting a count reveals the contributing file pairs with links to their outlines.
- `/hotspots` plots 90-day churn against complexity for the top 100 non-test files, with square-root
  fan-in bubble sizing, a labelled square-root complexity axis, directory colors, and a ranked table.
  Nearby bubbles spread horizontally by up to 0.32 commits to reduce overlap; tooltips and the table retain
  exact values. Filter by directory or commit count; select a bubble or file to open its outline.
- `/context` accepts a task and a budget of 200–64,000 estimated tokens, displays the exact packed
  agent-facing text, and links the highest-ranked dropped candidates. Estimates use ~4 characters/token.
- JSON API under `/api/*` (`stats`, `overview`, `feed`, `changes`, `search`, `symbol/:handle`, `file?path=`,
  `graph`, `modules`, `hotspots`, `context`, `impact`, `check`, `notes`). Paths that leave the repository are rejected.

The commands, MCP tools, hooks, UI and bench numbers are documented here as the
tasks that build them land (T14 finishes this file).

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

Real run, 2026-09-19, `Tims-MacBook-Pro-2.local`, Apple M5 Pro,
macOS arm64, Bun 1.4.2:

```text
cold index: 547.67 ms · target 4000 ms · check < 8000 ms PASS
graph: 2001 files · 5200 symbols · 5500 edges
no-op refresh: 65.67 ms p50 (n=21) · target 150 ms · check < 300 ms PASS
one-file edit → committed epoch: 49.20 ms p50 (n=21) · target 25 ms · check < 50 ms PASS
find: 0.17 ms p50 (n=21) · target 5 ms · check < 10 ms PASS
outline: 0.05 ms p50 (n=21) · target 5 ms · check < 10 ms PASS
show: 0.03 ms p50 (n=21) · target 5 ms · check < 10 ms PASS
impact depth 3: 0.09 ms p50 (n=21) · target 20 ms · check < 40 ms PASS
context 4k: 1.52 ms p50 (n=21) · target 60 ms · check < 120 ms PASS
full files vs outlines (entire corpus): 3637333 → 398650 bytes · saved 3238683 bytes (89.0%) · estimated tokens 910381 → 97890 (~4 chars/token)
naive target + callers vs context (20 targets, depth 3, 4k budget): 145331 → 150653 bytes · saved -5322 bytes (-3.7%) · estimated tokens 36337 → 37393 (~4 chars/token)
30-call show replay (10 targets, one body edit), without vs with ledger: 18933 → 7945 bytes · saved 10988 bytes (58.0%) · estimated tokens 4749 → 1988 (~4 chars/token)
post-edit hook process start → exit: 168.13 ms p50 (n=9) · target 150 ms · check < 300 ms PASS
```

Token counts are estimates at roughly four characters per token, not tokenizer
measurements. The context comparison uses 20 scripted targets and whole files
for their callers through depth three. On this corpus, the 4k pack includes
more context than that naive read and is 3.7% larger; savings are not guaranteed.
The ledger comparison replays 30 shows of 10 targets, including a body edit,
and checks that new, unchanged and changed bodies are distinguished. Incremental
and hook latency pass the 2× gate but exceed the spec's nominal targets in this run.
