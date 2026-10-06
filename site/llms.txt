# sgx

sgx is a local code knowledge graph that lets coding agents ask in symbols instead of reading files. Built on [tree-sitter](https://tree-sitter.github.io/tree-sitter/) and SQLite, it answers `find`, `outline`, `impact` and `check` from one index, to a person and to a model alike.

## Three commands to start

Run `bunx sgx.sh init --claude` once in a repository and your agent has the graph. From then on it asks with `find`, `outline` and `show` in place of grep and whole-file reads, and `check` runs after every edit.

```text
$ sgx init --claude
initialised .sgx/ in /var/folders/k3/bvwcdygn053bktwwbzm9c8vc0000gn/T/sgx-mini-HIiPLr · indexed 23 of 23 files (+23 ~0 -0) · 23 files · 44 symbols · 68 edges · epoch 1 · 66 ms · history mined
.mcp.json: added mcpServers.sgx → /Users/tim/workspace/sgx/dist/sgx mcp
.claude/settings.json: added hooks.SessionStart → /Users/tim/workspace/sgx/dist/sgx hook session-start
.claude/settings.json: added hooks.PostToolUse (Edit|Write|MultiEdit) → /Users/tim/workspace/sgx/dist/sgx hook post-edit
.claude/settings.json: added hooks.PreToolUse (Edit|Write|MultiEdit) → /Users/tim/workspace/sgx/dist/sgx hook pre-edit
.claude/settings.json: added hooks.PostToolUse (Read) → /Users/tim/workspace/sgx/dist/sgx hook post-read
map: 13 nodes (sgx mindmap; `sgx ui` opens it at /map)
mod: `sgx init --global` installs the sgx mod for the live map (what Claude is doing, side questions, branches); /mindmap opens it. One session only: `claude --plugin-dir /Users/tim/workspace/sgx/mod`
```

## Why a graph, not grep

Text search answers where a string appears. A graph answers what the code is and what it touches: `find` for the definition, `impact` for callers and tests, `docs` for the prose that governs it. Every edge carries a confidence, so a guess prints `~` instead of posing as fact.

```text
$ sgx find login --limit 3
@twtp1 fn    login(user: User, opts: LoginOpts = {}): Session   src/auth/login.ts:17
@89nj2 iface interface LoginOpts                                src/auth/types.ts:6
@jwcqd fn    testLogin(): void                                  tests/login.ts:3
```

## See consequences before you merge

`sgx impact --diff` reads your working diff as callers, tests and co-change partners, and `sgx github pr <n>` does the same for a pull request. `sgx ui` serves that graph on 127.0.0.1 when you would rather look than type.

```text
$ sgx github pr 42
#42 Retry login twice on 503
open · dana · login-retry → main · REVIEW_REQUIRED · 2026-01-01
checks     test failure
files      2 files · +12/-3 · 8 symbols · 3 callers in 4 files · 1 tests

symbols
  @twtp1 function  login src/auth/login.ts:17
  @atvdc class     SessionStore src/auth/store.ts:7

impact     3 callers in 4 files · 1 test · 0 co-change partners
   @eqdyv main src/cli.ts:3 (calls, depth 1)
   @jwcqd testLogin tests/login.ts:3 (calls, depth 1)
tests      tests/login.ts

reviewers  Test Author (2 files, 100%)
```

## Cheaper turns for your agent

`bunx sgx.sh init --claude` wires an MCP server and two hooks: `SessionStart` hands the agent a repo map, and `PostToolUse` tells it what each edit broke. It then asks for symbols and pays for what it reads, with `context --budget` capping the total.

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

## Symbols cost less than files

An agent without an index greps, gets every mention back, and reads whole files to tell them apart. `find`, `outline` and `show --level` are the replacement, and each one prints what it cost.

```text
$ sgx find login --limit 3
@twtp1 fn    login(user: User, opts: LoginOpts = {}): Session   src/auth/login.ts:17
@89nj2 iface interface LoginOpts                                src/auth/types.ts:6
@jwcqd fn    testLogin(): void                                  tests/login.ts:3
```

## Context sized to a budget

The expensive part of an agent is not finding code, it is sending too much of it. `context` takes a task and a budget and returns the code worth paying for, in a form that is stable enough to cache.

```text
$ sgx map --budget 200
repo map · ~193/200 tok · 25 files · 12 symbols · epoch 2

entry: go/cmd/main.go · py/app/service.py · src/cli.ts

go/greeter/ (1 file)
  @bpayd type Greeter struct  greeter.go:4
  @b32tr fn New() *Greeter  greeter.go:14

```

## Told before the tests run

Three findings an agent cannot see from the file it is editing. All three are real output, and all three are what the `PostToolUse` hook prints when it is not silent.

```text
$ sgx check --all
warn cycle src/core/a.ts import cycle src/core/a.ts -> src/core/b.ts -> src/core/a.ts
```

## Documents that go stale loudly

A repository is not only code. A document declares what it governs in its front matter, the graph carries an edge from it to every file it covers, and `check` reports the ones your change has left behind — in the same hook that reads the code.

```text
$ sgx docs --stale
docs/auth.md  2 commits behind src/auth/login.ts  owner platform
1 stale document
```

## Read a change as consequences

`impact` combines three kinds of evidence for one target or a whole working diff, and labels which is which rather than merging them into a single confident answer.

```text
$ sgx impact login --depth 1
impact @twtp1 login · src/auth/login.ts:17
2 callers in 3 files · 1 test · 1 co-change partner
direct
  ├⇢▶ @jb7pz module src/cli.ts:1  imports
  ├─▶ @eqdyv function main  src/cli.ts:3  calls
  ├⇢▶ @2pnq2 module src/index.ts:1  imports
  ├⇢▶ @kd19m module tests/login.ts:1  imports
  └─▶ @jwcqd function testLogin  tests/login.ts:3  calls
tests
  └─ tests/login.ts
co-change
  └─ src/auth/store.ts  support 1.00 (4 commits)
```

## Find code by what it does

The graph is syntactic, so `sgx find auth` misses `SessionStore` and `validateCredentials`. `sgx enrich` judges every eligible symbol into a concept — one request per symbol, three questions each, every answer carrying the model's own confidence.

```text
$ sgx where "caching"
cache (16) · 10 symbols
@h8kcy 100% perEpoch           src/ui/api.ts:156
@frevc  96% getCsr             src/context/csr.ts:40
@hkymv  88% ensureSynced       src/github/sync.ts:88
@m0s0e  84% REFRESH_MS         src/github/sync.ts:14
@m2ed7  78% Sources            src/render/symbols.ts:125
@2wswt  77% Sources.get        src/render/symbols.ts:129
@f9qvt  58% Resolver.localsOf  src/index/resolve.ts:205
@cw9ph  52% Resolver.sym       src/index/resolve.ts:173
@p4tnw  50% isDue              src/sources/cli.ts:32
@vwg5n  50% FetchOptions       src/sources/fetch.ts:67
```

## Deep where it can be

Nine languages get full symbol extraction with `calls`, `imports` and `tests` edges. Nine more get a compact structural outline, and their local imports, document links, resources and schema references still become edges where the target resolves.

## One graph, four ways in

The same answers reach a person and an agent: `sgx <command>`, `sgx mcp`, `sgx hook` and `sgx ui`. Nothing is a wrapper around the CLI — every surface opens the graph directly.

```text
$ sgx mcp --schema-cost
sgx mcp schema · 21 tools · 7,589 bytes · ~1,897 tok (est.)
lookup_candidates     440 B  ~110 tok
lookup_materialize    605 B  ~152 tok
find                  306 B  ~77 tok
search                402 B  ~100 tok
flavors               209 B  ~53 tok
outline               325 B  ~82 tok
show                  513 B  ~129 tok
edit                  309 B  ~78 tok
context               330 B  ~83 tok
impact                329 B  ~83 tok
docs                  297 B  ~75 tok
changes               132 B  ~33 tok
check                 218 B  ~55 tok
verify_edit           149 B  ~38 tok
recall                438 B  ~110 tok
where                 450 B  ~112 tok
git                   333 B  ~84 tok
pr                    342 B  ~86 tok
status                309 B  ~78 tok
note                  261 B  ~66 tok
mindmap               870 B  ~218 tok
```

## Mirror what you depend on

A vendor's API reference or a sibling checkout is not in your tree, so nothing checks your code against it. `sgx source add <uri> --as <name> --covers '<glob>'` mirrors it into `.sgx/sources/`, indexes it with the ordinary pipeline, and gives it the same `covers:` edge a local document gets.

```text
$ sgx source add ../vendor-docs --as vendor --covers 'src/billing/**' --ttl 7d
vendor: fetched · 1 file · 131 B

$ sgx source list
1 source

vendor  ../vendor-docs
  1 file · 131 B · synced 0s ago · trusted · ttl 1w
  covers src/billing/**
```

## See how agents use it

Every tool call is recorded in the repository's own `.sgx/graph.db` — which tool, with what arguments, how long it took, how many tokens came back, and what the agent called next. `SGX_USAGE=0` turns it off; nothing is ever sent anywhere.

```text
$ sgx usage
sgx usage · 8 calls · 2 sessions · 0s ago → 0s ago
~371 tok returned · 87 tok saved by the ledger · 25.0% errors · 1 finding · p50 15ms · p95 75ms

tool     calls  err  find   p50   p95  tok  share  saved  last
find         2    —     —  17ms  18ms  212    57%      —  0s ago
show         2    —     —   0ms   1ms  114    31%     87  0s ago
impact       1    1     —  15ms  15ms    0     0%      —  0s ago
index        1    —     —  75ms  75ms   23     6%      —  0s ago
outline      1    1     —   0ms   0ms   11     3%      —  0s ago
where        1    —     1  15ms  15ms   11     3%      —  0s ago

what follows what:
  find → where  ×1
  find → show  ×1
  index → find  ×1
  show → show  ×1
  show → outline  ×1
  where → impact  ×1

most repeated arguments:
  2× show {"handles":["@twtp1"],"fresh":false}
  1× outline {"path":"nope/nope.ts"}
  1× find {"query":"login","limit":20}
  1× where how do we log in
  1× find login

errors:
  1× outline: nothing indexed at 'nope/nope.ts'
  1× impact: sgx impact: needs a target (handle, path#name, name or file) or --diff

sessions:
  session   client           calls  err  find  tok  last    tools
  e4132ffc  mcp/claude-code      4    1     —  232  0s ago  show outline find
  cli:3420  cli                  4    1     1  139  0s ago  where index impact find
```

## Fix the instruction that allowed it

`sgx usage` cannot see what the agent did *instead* — an agent that never calls sgx looks perfect there. `sgx improve` reads the agent's own transcript beside the telemetry, ranks the workarounds by what they cost, and with `--apply` rewrites the guidance the next session is given.

```text
$ sgx improve
sgx improve · 52 sgx calls · 948 agent tool calls across 10 sessions
361 of them were questions sgx answers, costing ~195k tok of the agent's context

! displaced: the agent read a whole file 196× here, costing ~152k tok (~774 a call) · `show` cost ~1.4k tok a call here
  → route it to `show` / `outline`
    cat docs/telemetry.md && ls src/telemetry/
    git diff --stat && sed -n '1,80p' src/telemetry/record.ts

! displaced: the agent searched with grep 145× here, costing ~36k tok (~251 a call) · `where` cost ~145 tok a call here
  → route it to `where` / `find`

! stale: `where` was called 5× with no semantic layer built (1,532 symbols eligible)
  → `sgx enrich`

· costly: `check` returned 62% of every token sgx gave the agent (~37k tok over 14 calls)
  → tune its defaults, or give it a smaller budget when the agent calls it
```

## One repository, or everything

Repositories group into projects and projects into workspaces, and `--repo`, `--project`, `--workspace` or `--all` widens any command across them. Each repository still keeps its own graph and still works entirely on its own — the registry above them is one SQLite file holding no symbols. Delete it and nothing breaks.

```text
$ sgx index --all
app  indexed 2 of 2 files (+2 ~0 -0) · 2 files · 1 symbols · 0 edges · epoch 1 · 58 ms · history mined
ui   indexed 2 of 2 files (+2 ~0 -0) · 2 files · 1 symbols · 0 edges · epoch 1 · 57 ms · history mined

$ sgx repo link
2 repositories · 2 published packages · 1 cross-repo links

$ sgx workspace show
workspace acme · 1 project · 2 repositories · 4 files · 2 symbols · 0 edges

platform/
  app                       2 files       1 symbols  main           epoch 1
                       publishes @acme/app
  ui                        2 files       1 symbols  main           epoch 1
                       publishes @acme/ui

cross-repo imports
  app → ui  @acme/ui  1 file
```

## Fast enough for the loop

A deterministic corpus of 2,000 source files and 100,000 lines, TypeScript, Python and Go, with cross-file calls and 160 test files. A CI run with `--check` exits nonzero if any latency reaches twice its target.

```text
machine: Tims-MacBook-Pro-2.local · Apple M5 Pro · darwin/arm64 · Bun 1.4.2
corpus: 2,000 source files · 100,000 lines · TS 1,600 / Python 200 / Go 200 · 160 TS test files · cross-file calls and classes
timings: core library over one graph handle; cold includes parsing, inserts, resolution and git; hook includes binary startup; no warmup samples discarded
cold index: 522.45 ms · target 4000 ms · check < 8000 ms PASS
graph: 2001 files · 5200 symbols · 5500 edges
no-op refresh: 40.64 ms p50 (n=21) · target 150 ms · check < 300 ms PASS
one-file edit → committed epoch: 28.20 ms p50 (n=21) · target 25 ms · check < 50 ms PASS
find: 0.16 ms p50 (n=21) · target 5 ms · check < 10 ms PASS
outline: 0.05 ms p50 (n=21) · target 5 ms · check < 10 ms PASS
show: 0.03 ms p50 (n=21) · target 5 ms · check < 10 ms PASS
impact depth 3: 0.10 ms p50 (n=21) · target 20 ms · check < 40 ms PASS
context 4k: 1.66 ms p50 (n=21) · target 60 ms · check < 120 ms PASS
full files vs outlines (entire corpus): 3637333 → 398650 bytes · saved 3238683 bytes (89.0%) · estimated tokens 910381 → 97890 (~4 chars/token)
naive target + callers vs context (20 targets, depth 3, 4k budget): 145331 → 150653 bytes · saved -5322 bytes (-3.7%) · estimated tokens 36337 → 37393 (~4 chars/token)
30-call show replay (10 targets, one body edit), without vs with ledger: 18933 → 7945 bytes · saved 10988 bytes (58.0%) · estimated tokens 4749 → 1988 (~4 chars/token)
post-edit hook process start → exit: 140.20 ms p50 (n=9) · target 150 ms · check < 300 ms PASS
```

## What holds, and what does not

Two things leave the machine and nothing else does: the GitHub sync, and `sgx enrich` with `where --route`. Both are explicit, both stop at `SGX_OFFLINE=1`, and both replay from recorded files in the test suite. The columns below are the same list the boundaries section keeps.

## Before you index anything



## Install, index, ask

Run `bunx sgx.sh init --global` once to wire your agents for every repository, or `bunx sgx.sh init --claude` to index and wire one. There is nothing to install first; it needs Bun 1.4+ and git.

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

## Links

- Reference (the full README): https://sgx.sh/reference
- Repository: https://github.com/TimMikeladze/sgx
- Agent guide: https://sgx.sh/AGENTS.md
