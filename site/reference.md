# sgx

A live code knowledge graph that lets an agent ask in symbols instead of reading
files: a location, a signature, an outline, a blast radius, a context pack sized
to a budget you set — and, after every edit, what that edit broke elsewhere.

Index a repository once, then ask for symbols, compact outlines, budgeted context,
callers, tests and edit-time checks. A CLI, MCP server, wiring for Claude Code,
Codex, fx and opencode, and a local web UI share one SQLite graph. Indexing, analysis and the UI are entirely
local — the UI uses loopback HTTP and SSE — and the only code that reaches the
network is the GitHub sync, which you can turn off.

Repositories group into projects and projects into workspaces, so the same
questions can be asked of one repository or of everything you work on at once.
Each repository still keeps its own graph; a registry above them adds the
cross-repo import links and lets every command run wide. Local git history is
modelled in full — commits, per-file line counts, authors, ownership, branches —
and GitHub pull requests are fetched from the real API behind a provider
interface, so a pull request can be read as a blast radius rather than a list of
diffs. A semantic pass judges every symbol into a concept with a calibrated
confidence, so "where is auth handled?" finds the code whose names never say it.

It is not only code. A document declares what it governs in its front matter, and
the graph carries `documents` edges from prose to the files it covers — so a change
to `login` reports the design note that describes it, and `check` says when that
note has fallen behind the code.

## Install and start

Requires Bun 1.4+ and git. Nothing to install first: run it with `bunx`.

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

The package name is `sgx.sh`; the executable is `sgx`, and the samples below write it that
way. `init` creates `.sgx/graph.db` and `.sgx/.gitignore`; it does not edit your root
`.gitignore`. `--claude`, `--codex`, `--fx` and `--opencode` keep existing MCP servers, hooks and
instructions, adding only missing sgx entries. All four reject configuration
paths that resolve outside the repository, and any of them may be passed on its
own or together. To build sgx from a checkout, or run its working tree directly,
see [docs/development.md](docs/development.md).

## CLI reference

All commands accept `--root <dir>` and `--json`. The default root is the nearest
ancestor containing `.git`, otherwise the working directory. Scope flags
(`--repo`, `--project`, `--workspace`, `--all`) widen a command past one
repository; see [Workspaces](#workspaces-projects-and-repositories). Read commands refresh
the index first; `--no-refresh` skips that pass. `--help` lists commands and
`--version` reports the version. Watch/UI use JSON readiness/events; MCP always
speaks the MCP protocol and hooks retain their Claude Code output contract.

These samples were captured from the compiled binary in a temporary copy of
`test/fixtures/mini` with git history (2026-09-19; the agent-wiring samples on
2026-09-20). Paths, ports and timings are the
actual run's values; handles remain stable across body edits. Where described as
an excerpt, lines were omitted without rewriting the shown output. All `~` token
counts are estimates at roughly four characters per token.

### init, index, watch, stats

`init [--claude] [--codex] [--fx] [--opencode]` creates the graph and runs its first index:

```text
$ sgx init --claude
initialised .sgx/ in /var/folders/k3/bvwcdygn053bktwwbzm9c8vc0000gn/T/sgx-mini-HIiPLr · indexed 23 of 23 files (+23 ~0 -0) · 23 files · 44 symbols · 68 edges · epoch 1 · 66 ms · history mined
.mcp.json: added mcpServers.sgx → /Users/tim/workspace/sgx/dist/sgx mcp
.claude/settings.json: added hooks.SessionStart → /Users/tim/workspace/sgx/dist/sgx hook session-start
.claude/settings.json: added hooks.PostToolUse (Edit|Write|MultiEdit) → /Users/tim/workspace/sgx/dist/sgx hook post-edit
.claude/settings.json: added hooks.PreToolUse (Edit|Write|MultiEdit) → /Users/tim/workspace/sgx/dist/sgx hook pre-edit
.claude/settings.json: added hooks.PostToolUse (Read) → /Users/tim/workspace/sgx/dist/sgx hook post-read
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

`watch` keeps indexing until Ctrl-C. Edits are debounced into one epoch; failed batches retry with capped backoff. With `"enrich": "auto"` in `sgx.json` (or `--enrich`), the pending symbols are judged in the background ten seconds after the last edit settles. Startup from this run:

```text
$ sgx watch
watching /var/folders/k3/bvwcdygn053bktwwbzm9c8vc0000gn/T/sgx-mini-HIiPLr · up to date · 25 files · 52 symbols · 68 edges · epoch 3 · 14 ms
```

### eject

`eject [--claude] [--codex] [--fx] [--opencode] [--global] [--keep-index]` takes sgx back out
again: sgx's hooks, servers, `AGENTS.md` blocks, the opencode plugin, the shims and `.sgx/`
itself (docs/eject.md). Only sgx's own entries go — the strip helpers `init --reset` uses decide
what is sgx's — and a file left with nothing but sgx's entries (an `.mcp.json` that only ever
held the server) is deleted with the directory sgx created for it. No agent flag means all four.
`--global` ejects from `$HOME` instead of the repository, stripping entries but never deleting
the agent's own files (the plugin is the exception: sgx generated it whole). `--keep-index`
leaves `.sgx/` for the next `sgx init`.

```text
$ sgx eject
.mcp.json: removed 1 sgx entry
.mcp.json: removed the file (nothing but sgx was in it)
AGENTS.md: removed 1 sgx entry
AGENTS.md: removed the file (nothing but sgx was in it)
.claude/settings.json: removed 8 sgx entries
.claude/settings.json: removed the file (nothing but sgx was in it)
.opencode/plugins/sgx.js: removed the plugin
.sgx/: removed the index
```

### find, search, outline, show, edit, map, flavors, context

`find <query> [--limit 20] [--kind <kind>]` searches names, paths and docs,
boosting exact and prefix names before applying the result limit.

```text
$ sgx find login --limit 3
@twtp1 fn    login(user: User, opts: LoginOpts = {}): Session   src/auth/login.ts:17
@89nj2 iface interface LoginOpts                                src/auth/types.ts:6
@jwcqd fn    testLogin(): void                                  tests/login.ts:3
```

`search <text|/regex/> [paths…] [--limit 40]` is the text search `find` is not: any string —
an error message, a config key, a phrase in a doc — in indexed code and docs. Lower-case text
matches either case; `/…/` is a regular expression. Each hit is placed in the symbol or Markdown
section that holds it (its doc comment included), and one symbol prints at most four lines, so a
common word cannot flood the context. It is what the guard points a denied grep at.

```text
$ sgx search "invalid user"
search "invalid user" · 1 hit in 1 file

src/auth/login.ts
  @twtp1 fn login  :14-22
    16  throw new Error("invalid user");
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

A body over 120 lines comes back trimmed and numbered: nested symbols (a class's methods, a
section's subsections) fold to one line with their handle, then the middle is cut, and every cut
says how to ask for it. `--range 40-80` returns those file lines of the symbol, `--around "text"`
the lines near each match, and `--full` the whole body. The MCP tool takes the same as `range`,
`around` and `full`. A partial view is not recorded in the session ledger, so a later full `show`
still sends the body.

```text
$ sgx show validate --level 1
@f0daw fn validate(user: User): boolean  src/auth/login.ts:9
```

`edit <handle> --old <text> --new <text>` changes one symbol or Markdown section in place. `old`
only has to be unique *within that symbol*, so a few words do where a file-wide match needs several
lines; `--body <text>` replaces the whole symbol, doc comment included, and `-` reads either value
from stdin (a heredoc carries any quoting). The file is re-indexed before and after: an edit against
a symbol that changed on disk since it was indexed is refused, as are an `old` that is missing or
appears twice, and a file outside the git worktree. The answer is a short diff plus `check`'s
findings, so there is nothing to read back. It is the MCP `edit` tool, for agents that only have a
shell; `SGX_EDIT=0` turns both off.

```text
$ sgx edit login --old '"invalid user"' --new '"unknown user"'
edited @twtp1 login  src/auth/login.ts:17-25
--- a/src/auth/login.ts
+++ b/src/auth/login.ts
@@ -17,5 +17,5 @@
 export function login(user: User, opts: LoginOpts = {}): Session {
   if (!validate(user)) {
-    throw new Error("invalid user");
+    throw new Error("unknown user");
   }
   const token = `${formatName(user.name)}-${opts.remember ? "long" : "short"}`;
check: clean

$ sgx edit login --old user --new x
sgx edit: old text appears 6 times in @twtp1 (src/auth/login.ts:14-25); add a few words around it so it is unique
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
terms carry less weight. JSON and YAML keys are background: a task word landing on
a config key is a coincidence, not a request, so the packer skips them unless the
caller names one by handle or path — and still falls back to them when a question
about configuration has nothing else to answer with. They stay indexed either way,
because `find` and `docs` want them. Symbols are grouped by path and line; the footer lists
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

### verify-edit

`verify-edit` is one verdict on the working tree's change, in the order that finds the cheapest
failure first: `check` on the diff, then the repository's own type-check (a `typecheck` script,
else `tsc --noEmit`), then only the tests the graph says cover the changed symbols, each on its
own so the first failure names the file. Type errors in files the change did not touch are the
callers it broke, and are named. The failing line comes first; the whole log is in
`.sgx/verify.log`. The MCP tool `verify_edit` is the same call, for an agent finishing an edit
instead of running the whole suite and reading the tail.

```text
$ sgx verify-edit
not verified · 15 files, 36 symbols changed
FAIL tests src/mcp/mcp.test.ts: (fail) schema cost: every tool, sizes measured on the real tools/list, CLI prints them (62 s)
ok   check 20 findings, no errors (0 s)
ok   types clean (0 s)
full log: .sgx/verify.log
```

Before an edit lands, the pre-edit hook already says what it will break: when an Edit changes
what a function requires — a parameter without a default, a required key of its options object,
or the export itself — every call site the graph knows is read and the ones that no longer fit
are listed with their confidence, in the same turn (`src/claude/signature.ts`). Sites that pass a
variable or a spread are reported as unchecked: the type-check decides those.

```text
$ sgx hook pre-edit   # stdin: an Edit making `opts` required on login(user, opts = {})
signature: login(user: User, opts: LoginOpts = {}) → login(user: User, opts: LoginOpts)
call sites that no longer fit (2 of 2):
  src/cli.ts:5 1 argument, 2 required
  tests/login.ts:4 1 argument, 2 required
```

### impact, tests, check, hotspots

`impact <target|--diff> [--depth 3]` combines static callers/importers, tests
and git co-change evidence. Inferred relationships print `~`; syntactic
resolution is not a complete, type-checked call graph.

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

Architecture rules, file/test globs and the semantic layer's switches live in
repository-local `sgx.json` (`enrich`, `route`, `narrator` and accepted `concepts`
are described under [enrich and where](#enrich-and-where); `wiring` remembers the
mode `sgx init --claude` last chose, see [Auto mode](#auto-mode-the-default)):

```json
{
  "exclude": ["generated/**"],
  "tests": ["tests/**", "**/*.test.ts"],
  "rules": [{"name": "core-no-ui", "from": "src/core/**", "to": "src/ui/**"}]
}
```

`docs [<path>] [--stale]` reports which documents cover which code; see
[Documents](#documents). It exits 1 when `--stale` finds anything behind.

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

### git

`sgx git [status|log|show|authors|branches|remotes|owners]` reads the history
mined into the graph, plus the live working tree for `status`. History is mined
from one `git log --raw --numstat` pass over the last 2,000 commits when HEAD
moves; renames are not followed, so history belongs to the path it was made under.

```text
$ sgx git status
main · 388aa7f · 5 commits · 1 authors
working tree clean
```

```text
$ sgx git log --limit 4
388aa7f 2026-01-06 Test Author      +1/-0 1f  format note
d0ac0ba 2026-01-04 Test Author      +2/-0 2f  auth tweak 3
e496837 2026-01-03 Test Author      +2/-0 2f  auth tweak 2
e99edba 2026-01-02 Test Author      +2/-0 2f  auth tweak 1
```

```text
$ sgx git authors
    5 Test Author <author@example.com> · 23 files · +257/-0 · 2026-01-01…2026-01-06
```

```text
$ sgx git owners src/auth/login.ts
src/auth/login.ts · 1 author
  100% Test Author <author@example.com> · 4 commits · +30/-0 · last 2026-01-04
```

`log` takes `--limit`, `--path` and `--author`; `show <sha>` accepts an
abbreviated sha and lists the commit's files with their line counts.

### github

`sgx github [sync|repo|prs|issues|pr <n>|review <n>]` over the real GitHub GraphQL
API.

**Token**, first hit wins: `$SGX_GITHUB_TOKEN`, `$GITHUB_TOKEN`, `$GH_TOKEN`,
then `gh auth token`. So if you already use `gh`, there is nothing to configure.
The token is never stored, logged or printed, and the only header sgx sends about
itself is `User-Agent: sgx`.

**When it goes to the network:** `sync` always; any other `github` read (and the
UI's GitHub screen) when the cache is empty or older than 15 minutes. Never
during indexing, watching, the post-edit hook, `check` or `context`. `--offline`
or `SGX_OFFLINE=1` keeps it off the network entirely and answers from the cache.
A failed sync keeps the cache and tells you what failed.

```text
$ sgx github sync
cli/cli · api · 94 pull requests (63 open) · 57 issues (40 open) · 4824 API calls left until 2026-09-20 16:16
file lists truncated at 100 by the API for #13017
```

Each sync makes four passes at once: every open pull request — "what is in
flight" has to be complete — a recent window of any state (`--limit`, default
100), and the same two for issues. Rows are upserted, so syncing repeatedly
accumulates history rather than truncating it. `files(first: 100)` is a hard API
page, so a bigger pull request is reported as truncated rather than quietly
analysed short.

```text
$ sgx github prs --state all
#14475 open         Add a skill for chaptered CLI recordings                     BagToad        76f +16765/-0 2026-09-19
#14462 merged       Revert "Use internal Apple codesign action"                  williammartin  2f +3/-3 2026-09-15
· cli/cli · api · synced 2026-09-20 15:45
```

`pr <n>` is the point of the integration: the pull request's changed paths are
resolved into the graph and answered with the same blast radius `sgx impact`
gives, plus the reviewers the file history suggests and any downstream
repositories from the registry.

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

`review <n>` prints the same report followed by `check` findings scoped to the
changed files, and exits 1 on an error finding. And `check` itself now warns when
a file you are editing is also changed by an open pull request — the conflict you
would otherwise meet at merge time:

```text
$ sgx check
warn  open-pr  src/auth/login.ts  also changed by open pull request #42 (dana)
```

That finding reads only the cache, so it costs nothing on the post-edit hook.

**Testing and pinning.** `$SGX_GITHUB_FIXTURE`, else `<root>/.sgx/github.json`,
replays recorded responses and wins over the API. The test suite and `bun run e2e`
use it and never touch the network; `bun run scripts/record-github.ts <owner/name>`
re-records the API payloads in `test/fixtures/github/` that the mapping is tested
against.

### enrich and where

The graph is syntactic, so `sgx find auth` misses `SessionStore` and
`validateCredentials`. `sgx enrich` judges every eligible symbol into a concept —
one request per symbol to TypeSafe's System One model, three questions each
(concept, public API, change risk), each answer carrying the model's own
confidence.

```text
$ sgx enrich --vocabulary
40 concepts
  auth               role  authentication, authorization, sessions, tokens, credentials
  resilience         role  retries, timeouts, backoff, circuit breaking and error recovery
  …
  ui                 repo  code under the ui directory (42 files)
  nextjs             repo  Next.js framework code
```

Half the vocabulary is universal roles; half is derived from the repository's own
directories, package names and detected flavors, so nothing is generated and the
list is reproducible from the graph. Docs, tests and hidden trees contribute
nothing.

```text
$ sgx enrich
jev-latest · judged 1,694 of 1,694 sent (1,714 eligible) · 40 concepts, 37 in use · 20944 ms · 2,311,847 input tokens
```

That is the whole of sgx: 1,694 symbols in 21 seconds, about ten cents. It is
incremental by body hash, so a second run sends only the symbols whose bodies
changed, and `--limit` enriches a large repository in slices.

**Leaving it to sgx.** `sgx enrich --auto` writes `"enrich": "auto"` into
`sgx.json`. From then on `sgx index` and `sgx watch` enrich the pending symbols
themselves — a detached background pass, announced in one line, logged to
`.sgx/enrich.log`, and never more than one enricher per repository at a time.
`sgx watch --enrich` turns it on for that process only, and `sgx enrich --auto
off` turns it off. Because a first pass on a big repository is real money, it is
off until asked for.

```text
$ sgx index
indexed 23 of 23 files (+23 ~0 -0) · 23 files · 44 symbols · 68 edges · epoch 1 · 65 ms · history mined
auto-enriching 32 symbols in the background · log: .sgx/enrich.log
```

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

Ten hits is the default, and the concept column is gone because every hit came
from the same concept — the header already says which. Twenty hits with the word
`cache` repeated down the side made `where` the most expensive tool sgx had, at
40% of every token it returned to one agent; the same five questions now cost
52% fewer tokens. Pass `--limit` for more.

None of those first four say "cache" in their name. `sgx find --concept cache` filters
lexical search the same way, and `sgx enrich --concepts` and `--status` show the
vocabulary in use and how much of the repository has been judged.

Concept matching is lexical, and a word is weighted by how many concept
descriptions share it — "sessions" routes to `auth`, "service" routes nowhere.
When the words match no concept, or only weakly, `where` asks jev once to route
the question onto the vocabulary, caches the answer in SQLite, and says the model
chose the concepts:

```text
$ sgx where "where do we prove who the caller is before talking to a hosted service"
auth (8) · 8 symbols
concepts chosen by the model (jev-1.13.0, cached), not by the question's words
@7nxv1  99% requireToken    src/github/token.ts:35
@pzvtw  95% TokenError      src/github/token.ts:15
@8hrb7  93% TokenSource     src/github/token.ts:9
@fzx1a  93% fromGhCli       src/github/token.ts:18
```

The cache is keyed on the question and a fingerprint of the vocabulary, so an
enrichment pass that adds or rewords a concept invalidates old routes and one
that only re-judges symbols does not. A strong lexical match never pays for a
call; `--route` forces one; `"route": "off"` in `sgx.json` leaves routing to
`--route` alone. Routing is allowed to answer *nothing* — the vocabulary it is
given carries an explicit "none of these" option, because a `choice` question
always picks something:

```text
$ sgx where "kubernetes sidecar injection"
no concept covers 'kubernetes sidecar injection' (the model, jev-1.13.0, chose none of these) — matching names instead
@z19hz fn repoMap(graph: Graph, opts: { budget?: number } = {}): RepoMap   src/render/map.ts:61
```

**Two confidences, never merged.** The percentage on a symbol line is the judge's
confidence that the *symbol* belongs to the concept. Whether the *question* is
about that concept is a separate thing, and it is the one to read first, so it
goes in the header. Every description word unique to one concept scores the same,
which means the score alone cannot tell a good detail match from a bad one:
`sessions` and `session ledger resending bodies` both reach `auth` with exactly
1.5. What separates them is how much of the question the match explains, so a
lone word inside a longer question is weak — routed when routing can run, and
labelled as weak when it cannot:

```text
$ SGX_OFFLINE=1 sgx where "session ledger resending bodies"
auth (8) · 8 symbols
weak match: 1 of 4 question words reached 'auth' — `--route` asks the model instead
@7nxv1  99% requireToken    src/github/token.ts:35
```

A routed answer is never weak: the model judged the whole question, and its
`choice` probability is calibrated. Routing does not always beat the words: over
53 `where` questions (23 from real agent calls, 30 written without looking at the
vocabulary), lexical matching found the concept a person would pick for 30 and
routing for 24, because jev abstains when the vocabulary is a list of directory
names. After accepting seven proposed concepts (below) the same questions scored
38 and 32. The numbers are in
[the proposal](docs/superpowers/plans/2026-09-21-second-model-proposal.md#verification).

**Growing the vocabulary.** When routing keeps choosing "none of these", the
vocabulary is thin. `sgx enrich --propose [n]` prints what a coding agent needs to
propose up to *n* concepts — the vocabulary, the questions no concept covered, the
symbols whose best concept is weak, and every directory's names — and the format
to write them in, `.sgx/concepts.suggest.md`:

```text
$ sgx enrich --propose 6
# Concept proposals · sgx · epoch 1352

Propose up to 6 new concepts for this repository's vocabulary, where the evidence below shows it is thin.
```

A person ticks the proposals to keep; `sgx enrich --accept` copies only ticked,
well-formed ones into `sgx.json` under `"concepts"`, where the vocabulary treats
them like the concepts it derives from directories. Nothing is accepted by
itself, and `sgx enrich --force` re-judges against the new vocabulary.

**Generated summaries.** `sgx narrate` asks a second model, Claude Haiku 4.5, for
one sentence per concept and per directory, stored with the hash of the member
set it was written from — a summary whose members changed is hidden, never served
stale — and served only by `sgx context --summaries`, labelled `generated: <model> <date>`.
It is off by default: `"narrator": { "summaries": "ask" }` allows `sgx narrate`,
`"auto"` also runs it after each auto-enrichment pass. The transport is the
Anthropic API (`$ANTHROPIC_API_KEY`), or the `claude` CLI's login with
`"provider": "claude-cli"`; thinking is off and the model never changes silently.
`--estimate` prices a pass and `--status` counts fresh ones. On this repository:

```text
$ sgx narrate
claude-haiku-4-5-20251001 (thinking off, claude-cli) · wrote 74 of 74 pending (74 subjects) · 139,247 input + 3,341 output tokens · $0.1560 · 54 s
```

Summaries have not earned a place in packs by default: at a fixed token budget,
`bun run eval:context --summaries` recalls the same 48 of 68 expected symbols as
without them, and packs 1.9 fewer symbols on average. So a pack carries them only
when asked, and `sgx narrate` settings govern writing them, not serving them.

**Keys and the network.** jev needs `$SGX_TYPESAFE_API_KEY` or `$TYPESAFE_API_KEY`;
the narrator needs `$ANTHROPIC_API_KEY` or the `claude-cli` provider. The
semantic layer reaches a model three ways and no others: jev judges symbols in
`sgx enrich` (run by hand, or by `sgx index` and `sgx watch` in the background
under `"enrich": "auto"`); jev routes a `where` question whose lexical match is
weak or empty, or any question under `--route`, once per question and vocabulary;
and the narrator writes summaries on `sgx narrate` (or after an auto-enrichment
pass under `"summaries": "auto"`). `SGX_OFFLINE=1` stops all three, and every
query otherwise reads SQLite. Recorded answers in `.sgx/semantic.json`
(judgements and routes) and `.sgx/narrator.json` replace the models entirely and
are how the test suite and `bun run e2e` run — regenerate judgements with
`bun run scripts/record-semantic.ts` and summaries with `sgx narrate --record fixture`.

**Precision, not just recall.** `sgx enrich --edges` asks about the edges the
graph already admits it is guessing at. On this repository that is 1,366 ambiguous
edges across 513 call sites and 4,673 `tests` edges — the latter being three-hop
reachability, which is generous. In a sample of 25, 18 `tests` edges were rejected
and the rejections were right: `src/github/api.test.ts` does not exercise
`findToken` or `Sources.get`, and the edges it kept (`ApiProvider.fetch`,
`ApiProvider.page`) are the ones it really does. Verdicts are stored by handle, so
they survive re-indexing. `sgx enrich --precision` shows how much is still a guess.

```text
$ sgx enrich --precision
1,325 ambiguous edges in 494 call sites · 4,655 tests edges · 92 judged (25 confirmed, 42 rejected, 18 tests edges dropped)
```

**Across a workspace.** `sgx where --all` answers from every repository, and
`sgx where --all --shared` lists the concepts two or more of them share — two
repositories both doing auth are related whether or not one imports the other,
which is the thing package-name links cannot see.

**Before you spend anything.** `sgx enrich --estimate` prices a pass first, and
the `/concepts` screen's button carries the same number.

```text
$ sgx enrich --estimate
~1,245 symbols × 40 concepts ≈ 1,718,100 input tokens ≈ $0.07 and ~39s (estimates)
```

**What it is worth, measured.** `bun run eval:context --no-semantic` packs context
without concept seeds. On this repository the semantic layer moves overall recall
from 75% to 78% and flips one case outright: "caching computed results so they are
not recomputed" finds `perEpoch`, which the lexical packer never reached. That is
a modest gain on the packer; the larger one is `sgx where`, which answers a
question the graph previously could not.

### recall

A prompt pasted from an earlier session names things the code does not: "the A/B",
"the show cost question". `where` has nothing to match them against. `sgx recall`
searches what was *said and done* instead — agent turns from Claude Code, Codex,
opencode and fx transcripts, the commit log, and unmerged branches — and answers
with the handles each one touched.

```text
$ sgx recall "A/B on haiku, 3 heavy tasks, show cost question"
recall "A/B on haiku, 3 heavy tasks, show cost question" · 5 hits

turn · claude · 2026-09-21 · session c1bbe19c
  Ranked by payoff. I'd start with 1. 1. **Per-question measurement.** Today the A/B is 3 heavy tasks on haiku. …

turn · claude · 2026-09-21 · session 67ecc661
  Yes, do 1 and 2 together. They need the same runs: one harness gives each task's cost, turn count and final answer, …
  touched: @6cnpm @7ae6h @rbz9n @zxfcd @z8rt6 @se2qs @cc3xw @3v47s +48
```

Only the prose is indexed: the prompt that opened a turn, what the agent wrote,
and the paths and handles its tool calls named — never tool output or thinking.
Commits link to the symbols their hunks overlap; a hit whose symbols have all
changed since says so (`changed since: …`) and ranks lower. `--kind`,
`--since 14d` and `--limit` narrow it.

It also works without being asked. In Claude Code, a prompt carrying a pasted
block is checked against earlier sessions by the `UserPromptSubmit` hook, and a
near-verbatim match adds one line to the context — session, date and handles,
never the transcript's text. The MCP `where` tool appends the top recall hits when
no concept matches.

Everything stays in `.sgx/graph.db`, secrets are redacted before they are
stored, and nothing reaches telemetry. `sgx recall --forget <session>`,
`--forget-since 1d` and `--forget-all` delete rows; `"recall": {"enabled": false}`
in `.sgx/config.json` turns it off. See `docs/recall.md`; what comes next
(embeddings, tool-output digests, branch symbols, and the gaps above) is planned
in `docs/superpowers/plans/2026-09-20-recall-next.md`.

## Workspaces, projects and repositories

A workspace holds projects; a project holds repositories. Every repository keeps
its own `.sgx/graph.db`, so nothing about indexing, watching or the ledger
changes and a repository still works entirely on its own. The registry that
records the structure is one SQLite file outside them all — `$SGX_HOME/registry.db`,
default `~/.sgx` — holding no symbols. Delete it and every repository still works.
sgx never creates it as a side effect of an ordinary single-repo run.

```text
$ sgx workspace add acme
workspace acme · active

$ sgx repo add ~/work/ui --project platform --name ui
added acme/platform/ui · /Users/you/work/ui

$ sgx repo add ~/work/app --project platform --name app
added acme/platform/app · /Users/you/work/app
```

`sgx repo scan <dir> [--depth 3]` registers every git checkout it finds and does
not descend into one. `sgx repo link` re-derives the cross-repo links: a
repository publishes the package names in its manifests and consumes the import
sources that resolved to nothing inside it, and a consumed source that equals, or
is a subpath of, another repository's published name is a link. Matching is
exact — `@acme/ui` matches `@acme/ui/button` and never `@acme/ui-kit`.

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

Scope flags decide what a command runs over:

| Flag | Scope |
| --- | --- |
| *(none)* | the repository containing the working directory, registered or not |
| `--repo <slug\|project/slug\|path>` | that one repository |
| `--project <slug>` | every repository in the project |
| `--workspace <slug>` | every repository in the workspace |
| `--all` | every repository in the active workspace |

One repository always takes the ordinary single-repo code path, so behaviour with
no scope flag is unchanged. A wider scope is federated by `index`, `find`,
`stats`, `hotspots`, `changes`, `impact`, `context` and `ui`; every other command
says it works on one repository at a time rather than quietly answering for one.

```text
$ sgx find renderButton --all
ui  @aq0dz fn renderButton(label: string): string   src/button.ts:1

$ sgx impact renderButton --all
ui · 0 callers in 0 files · 0 tests · 0 co-change partners
  downstream app imports @acme/ui in 1 file

$ sgx stats --all
workspace acme · 2 repositories · 4 files · 16 lines · 2 symbols · 0 edges
  app  epoch    1 ·      2 files ·       1 symbols ·       0 edges
  ui   epoch    1 ·      2 files ·       1 symbols ·       0 edges
languages json 2 · typescript 2
```

Federated answers merge per-repository results; no query joins across SQLite
files. `find` merges by score, `hotspots` and `changes` by score and epoch, and
`context` splits the budget by how well each repository matches the task — every
repository packs a small probe first and the budget is shared in proportion to the
probes' seed scores, so an unrelated repository costs a header and nothing more.
`impact` adds the downstream repositories, which is the reason multi-repo exists:
package-level, not type-accurate, and reported as such.

`sgx workspace list|add|use|remove|show`, `sgx project list|add|remove` and
`sgx repo list|add|scan|remove|link` manage the registry. `$SGX_WORKSPACE`
overrides the active workspace for one run.

## Language support

sgx deeply indexes TypeScript/TSX, JavaScript/JSX, Python, Go, Rust, C#,
Java, PHP, and Ruby. It also builds compact structural outlines for Lua,
Racket, SQL (`.sql`/`.ddl`/`.psql`), Markdown, JSON, YAML, HTML/HTMX, CSS, and
GraphQL (`.graphql`/`.gql`). Local imports, module paths,
document links, resources, and schema references become graph edges where
their repository targets can be resolved. Other files remain searchable by
path and participate in churn and co-change analysis.

SQL has no tree-sitter grammar in `@vscode/tree-sitter-wasm`, so it takes the same
text-extractor path as Lua, Racket and GraphQL, and is dialect-agnostic on purpose.
`CREATE TABLE` becomes a `table` symbol with a `column` child per definition;
views, functions, procedures, triggers, types and indexes each become a symbol; and
`REFERENCES`, `ALTER TABLE`, `FROM` and `JOIN` become ordinary references, so a
foreign key resolves through the same rules as a function call. Comments and string
literals are blanked before scanning, so a `CREATE TABLE` inside a default value
declares nothing.

```text
$ sgx outline db/schema.sql
db/schema.sql · 17 lines · outline ~116 tok (full ~118)
@a7f10 table accounts
  @8ccay id BIGSERIAL PRIMARY KEY
  @hd786 email TEXT NOT NULL UNIQUE
  @m0ddr created_at TIMESTAMPTZ NOT NULL DEFAULT now()
@3984n table sessions
  @excsk id UUID PRIMARY KEY
  @2stvy account BIGINT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE
@w1ry2 index sessions_account INDEX sessions_account ON sessions (account)
@73vxx view active_sessions VIEW active_sessions AS SELECT s.id FROM sessions s JOIN accounts a ON a.id = s.account
```

The foreign key is an edge, so a table has a blast radius like anything else:

```text
$ sgx impact accounts --depth 1
impact @a7f10 accounts · db/schema.sql:1
2 callers in 1 file · 0 tests · 0 co-change partners
direct
  ├⋯▶ @2stvy column sessions.account  db/schema.sql:11  references ~0.90
  └⋯▶ @73vxx view active_sessions  db/schema.sql:16  references ~0.90
documented by
  └─ docs/auth.md
```

YAML keys with scalar values are indexed to two levels of nesting, so `runs-on:
ubuntu-latest` and `image: postgres:16` are searchable; deeper leaves are left out
rather than flooding the graph. Markdown files carry a real module doc for the
first time — front-matter `title`/`description`, else the opening paragraph — which
is what lets search and `context` rank a document at all.

Extension mappings and display metadata live in
`src/parse/language-meta.ts`; parser implementations live behind the registry
in `src/parse/registry.ts`.

## Documents

A repository is not only code, and the prose beside it is what goes stale silently.
A document declares what it governs in its front matter; the graph carries
`documents` edges from it to the files it covers; and `check` reports the ones a
change has left behind. The design is in [docs/documents.md](docs/documents.md).

Front matter is the `---` block at the top of a Markdown file. Every top-level key
becomes a searchable `key` symbol, scalars included, and five keys mean something
to sgx:

| Key | Meaning |
| --- | --- |
| `title` | Display name; becomes the module doc, so `find` and `context` can rank the document |
| `description` | Appended to that doc |
| `owner` | Who answers for it; printed on every finding |
| `status` | `deprecated`, `obsolete`, `archived` or `superseded` never raises a staleness finding |
| `covers` | Globs or paths: **what this document governs** |

Edges come from three sources, each with its own confidence, and nothing else:

| Source | Confidence |
| --- | --- |
| A front-matter `covers:` glob that matches the file | 1.0 |
| A Markdown link that resolves to a repository file, optionally `#symbol` | 0.9 |
| A fenced block whose info string names a repository path | 0.7 |

A path or a name merely mentioned in prose is deliberately **not** a source.
Prose-to-code inference is noisy, and a finding is only worth having if it is
trusted. `covers:` is the answer for anything a link cannot express.

`sgx docs` lists every document, what it covers and whether the code has moved on:

```text
$ sgx docs
docs/auth.md  covers   4  up to date  current · platform
1 document · 0 behind
```

`sgx docs <path>` answers in both directions — what documents a file, and what a
document covers:

```text
$ sgx docs src/auth/login.ts
src/auth/login.ts is documented by:
  docs/auth.md → login  How login works
```

`sgx docs --stale` is the repository-wide sweep, and exits 1 when anything is
behind, so it works as a CI gate. "Behind" means commits that touched a covered
file after the document itself last moved:

```text
$ sgx docs --stale
docs/auth.md  2 commits behind src/auth/login.ts  owner platform
1 stale document
```

The point of all of it is the finding. `check` raises `stale-doc` when you change a
covered file and leave its document alone, which puts it in the post-edit hook,
where an agent that has just edited `login` is told what it has invalidated:

```text
$ sgx check
warn stale-doc docs/auth.md documents src/auth/login.ts, which you changed; the document is 2 commits behind it (owner: platform)
0 errors · 1 warning · 0 info
```

`check --all` sweeps every `documents` edge instead of the change set. Both read
only tables already in the graph — no network, no extra git process — so the guard
costs the hook nothing. `sgx impact` gains a `documented by` section for the same
reason, and `/api/symbol/:handle` and `/api/file` carry `documents`.

Coverage is a claim the repository makes about itself, not a measurement. A
`covers:` glob can be wrong, a link can point at the wrong file, and a document can
be current while its git timestamp is old. The finding says what it saw — which
document, which file, how many commits — and lets the reader judge.

## Remote sources

A repository depends on things that are not in it: a vendor's API reference, a
runbook, a sibling checkout you read constantly. `sgx source` fetches those into
`.sgx/sources/<name>/`, indexes them with the ordinary pipeline, and gives them
the same treatment documents get — symbols, handles, search, `covers:` and
staleness. The design, and what it deliberately refuses, is in
[docs/remote-sources.md](docs/remote-sources.md).

```text
$ sgx source add ../vendor-docs --as vendor --covers 'src/billing/**' --ttl 7d
vendor: fetched · 1 file · 131 B

$ sgx source list
1 source

vendor  ../vendor-docs
  1 file · 131 B · synced 0s ago · trusted · ttl 1w
  covers src/billing/**
```

Once it is in, a mirrored page is ordinary graph content:

```text
$ sgx find charge --limit 5
@qdsrj fn      chargeCustomer(id: string, cents: number)   src/billing/charge.ts:1
@y5mzv section ## charge.failed                            .sgx/sources/vendor/webhooks.md:7
@3kekz section ## charge.succeeded                         .sgx/sources/vendor/webhooks.md:3

$ sgx source show vendor
vendor · ../vendor-docs
trusted · text · ttl 1w · synced 3m ago · changed 3m ago
1 file · 131 B

  .sgx/sources/vendor/webhooks.md · 9 lines

covers src/billing/charge.ts
```

The last line is the point of the feature. The manifest's `covers:` becomes a
`documents` edge, so the vendor's reference governs billing code exactly as
`docs/auth.md` would: when the code moves on and the reference does not, it is
reported by `sgx docs --stale` and warned about by `sgx check` as a `stale-doc`
finding, naming the mirrored page and how many commits it is behind. A mirrored
file has no commits of its own, so its last fetch stands in for the timestamp.

### What it fetches

| URI | What happens |
| --- | --- |
| a path, or `file://…` | a file, or a directory of text files, is mirrored (`.md`, `.txt`, `.sql`, `.graphql`, `.json`, `.yaml`, `.toml`, `.csv`, …) |
| `https://…` serving Markdown or plain text | the body is mirrored, with `ETag`/`Last-Modified` for the next sync |
| `https://…` serving HTML | refused, naming tier 2 as the change that would support it |
| `git+https://…` | refused, naming tier 4 |

`sgx source add|sync` are the only commands in the sources layer that touch the network.
`check`, `context`, `find`, the MCP server and the hooks all read the mirror, so a
source that is unreachable today still answers, and a flaky CDN can never block
an edit-time guard. A failed sync keeps the previous snapshot and records why.

### Refreshing, on purpose

`--ttl` is not a scheduler. It marks a source `due` in `sgx source list`, and
`sgx source sync --stale` fetches those and nothing else — an unchanged page is a
conditional request answered `304`, so a due source that has not moved costs one
round trip and no re-index. Three ways to run it, none of them on by default:

```sh
sgx source sync --stale                        # by hand, or from cron / CI
sgx watch --sync-sources [--sync-every 15m]    # while the watcher is already running
sgx init --claude --sync-sources               # a SessionStart hook, for Claude Code, Codex, fx or opencode
```

`--sync-sources` on `init` installs exactly one extra hook:
`sgx source sync --stale --quiet --deadline 10`. Bounded and silent by
construction — ten seconds for the whole run, whatever it does not reach is
reported as `skipped` and waits for next time, and it prints nothing unless
something actually changed or failed. The watcher's timer is the same shape: a
check every 15 minutes, a 60-second deadline per tick, and no output when nothing
was due. Without the flag, none of sgx's wiring ever reaches the network.

### The manifest, and what is committed

`.sgx/sources.toml` is written by `sgx source add` and is meant to be committed —
it is how a team shares sources. `.sgx/.gitignore` is rewritten to keep it and
ignore everything else, so the mirror and the graph stay out of git. `sgx source
sync` reconciles the graph with the manifest first: a source someone added in a
pull request is fetched, and one they removed is dropped.

```toml
[[source]]
name = "vendor"
uri = "../vendor-docs"
covers = ["src/billing/**"]
ttl = "1w"
```

### Trust

Mirrored text is the one input to sgx that a third party writes, and it is treated
that way:

- **Data, never instructions.** Any MCP result containing mirrored content is
  prefixed with a notice naming the sources it came from and saying exactly that.
  Nothing fetched is ever executed, and no JavaScript is run to fetch it.
- **`context` leaves it out by default.** `--remote` opts in, and even then remote
  text may take at most 25% of the budget, so a documentation page cannot evict
  the function you are editing.
- **Nothing identifying goes out.** The request carries `User-Agent: sgx` and
  conditional-request headers. No repository name, no user, no token, no cookie.
- **Bounded.** 2 MB per body, 500 files per directory, at most 3 redirects, and a
  redirect that leaves the original host is refused rather than followed.
- The worktree pass never reaches the network, and never deletes a mirrored file:
  `files.source_id` marks them, and only the sync that owns a source removes one.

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

On `initialize` the server sends **instructions** (`src/mcp/instructions.ts`),
which the client puts in the agent's system prompt. They route one habit per
tool — `where`/`find` instead of grep, `outline` instead of opening a file to see
what is in it, `show` instead of reading around a symbol, `context` instead of
exploring file by file, `impact` before editing a shared symbol, `check` after
editing — because an agent that is merely offered the tools keeps reaching for
grep and whole-file reads, which it always has. The same first line is prepended
to the SessionStart hook output, for clients that ignore server instructions.

Routing is only half of it. An agent that gets an error does not retry
differently, it leaves — and `sgx improve` then writes the failure into
`.sgx/instructions.md`, so one bad answer costs every future session too. So no
tool dead-ends (`docs/routing.md`): `where` falls back to name search on a
repository with no semantic layer, `impact` with no target reads the working
diff, `outline` on an unknown path answers with the closest indexed ones, and a
handle that no longer resolves is looked up by name. A repaired call is recorded
as `recovered` rather than `error`, so it never becomes an instruction to stop
calling the tool. `SGX_AUTO=0` turns the repairs off.

The original eight text tools are preserved. Framework flavors add one text tool,
Jev adds two structured lookup tools, git/GitHub add two, the semantic layer adds
`where`, documents add `docs`, `hunt` locates the code behind a symptom, and
`status` reports the index itself, `search` finds any text, `edit` changes a
symbol by handle and `recall` searches what was said and committed before, for
**20 current tools** (19 with `SGX_EDIT=0`):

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

Coding agents (Claude Code, Codex, opencode, fx, by the name they give in `initialize`) are not
sent `lookup_*`, `flavors`, `docs`, `changes`, `git`, `pr` or `note` in `tools/list`: telemetry shows
0–2 calls each, and every listed tool is paid for in every session. They still answer when called,
so Jev's `lookup_*` calls are unaffected; `SGX_MCP_TOOLS=all` lists them again.

When a `search` hits at most two symbols, each one of at most 40 lines comes back whole, with the
hit lines marked `>`. An agent would otherwise have called `show` next, and every call re-reads the
session's context.

`sgx mcp --schema-cost` measures the actual SDK `tools/list` response. JSON
array punctuation is included in the total; estimates are not tokenizer counts.

```text
$ sgx mcp --schema-cost
sgx mcp schema · 20 tools · 6,845 bytes · ~1,711 tok (est.)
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
hunt                  322 B  ~81 tok
docs                  297 B  ~75 tok
changes               132 B  ~33 tok
check                 218 B  ~55 tok
recall                412 B  ~103 tok
where                 430 B  ~107 tok
git                   333 B  ~84 tok
pr                    342 B  ~86 tok
status                309 B  ~78 tok
note                  261 B  ~66 tok
```

Text-tool responses end with `· epoch N`. `show` and `context` remember sent
body hashes for this server session: unchanged source becomes a one-line
`≡ unchanged since sent` reference; changed bodies are resent and marked changed.
`show`'s `fresh=true` bypasses deduplication. Compaction resets the ledger.
Separate clients/server processes have separate ledgers.

## Usage telemetry: how agents use sgx

Every tool call is recorded locally, in the repository's own `.sgx/graph.db`
(`docs/telemetry.md`): which tool, with what arguments, how long it took, how
many tokens came back, whether the session ledger kept anything out of the
response, and what the agent called next. MCP calls are recorded in the one
handler every agent call passes through; CLI runs are recorded the same way, in a
session shared by one shell (`$SGX_SESSION`, else `cli:<ppid>`). `SGX_USAGE=0`
turns it off; nothing is ever sent anywhere; retention is 50,000 calls.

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

A **finding** is not a failure. `check` exits 1 because it found drift, `where`
because there is no semantic layer yet: the tool ran, and the answer is negative.
Those get their own column and stay out of the error rate, which is reserved for
misuse, missing preconditions and crashes. The reason is recorded either way —
MCP tools return their message, and a CLI run's is taken from what it printed.

`share` is the tool's share of every token sgx returned in the window: the fastest
way to see which tool is spending the agent's context.

`--trace` prints the calls themselves, newest first, errors marked `!` and
findings `~`, each carrying the message the agent received:

```text
$ sgx usage --trace --limit 6
when    session   #  tool        ms  tok  args
0s ago  e4132ffc  4  !outline   0ms   11  {"path":"nope/nope.ts"} → nothing indexed at 'nope/nope.ts'
0s ago  e4132ffc  3  show       0ms   14  {"handles":["@twtp1"],"fresh":false}
0s ago  e4132ffc  2  show       1ms  100  {"handles":["@twtp1"],"fresh":false}
0s ago  e4132ffc  1  find      18ms  107  {"query":"login","limit":20}
0s ago  cli:3420  4  !impact   15ms    0   → sgx impact: needs a target (handle, path#name, name or file) or --diff
0s ago  cli:3420  3  ~where    15ms   11  how do we log in → no semantic layer yet — run `sgx enrich`
```

`--by` regroups the same numbers by agent, surface, session, repository or project.
Every call records the agent that made it — `clientInfo` over MCP, the environment the
agent left behind for a CLI run (`docs/usage-breakdown.md`) — so "which agent is
actually using sgx" is one flag:

```text
$ sgx usage --by agent
sgx usage by agent · 143 calls · 3 agents

agent        calls  err  find   p50    p95   tok  share  saved  last    tools
claude-code    115   38     3  56ms  482ms  173k    80%   1.4k  3m ago  where show context impact check
codex           26    4     —   1ms   82ms   13k    18%      —  0s ago  find outline
shell            2    —     —  17ms   41ms   247     1%      —  0s ago  check
```

`--by repo` and `--by project` are cross-repository, so they take a scope — each
repository answers from its own graph and the rows merge, like every federated command:

```text
$ sgx usage --by repo --all
sgx usage by repo · 143 calls · 2 repos

repo  calls  err  find   p50    p95   tok  share  saved  last     tools
sgx     140   42     3  52ms  346ms  186k    98%   1.4k  21s ago  check hook outline impact show
api       3    —     —  18ms   54ms    43     2%      —  0s ago   find index repo
```

`--sessions` lists sessions, `--clear` forgets everything, and `--json` emits the
whole summary. Filters: `--since 30m|24h|7d|2w`, `--tool <name>`, `--agent <name>`,
`--session <id>`, `--surface mcp|cli`, `--limit <n>`. The same numbers are on the
`/usage` screen of the web UI, with charts and a live trace.

The readings worth acting on: which tools an agent actually reaches for, which
ones it fails against and with what message, what each one costs its context in
tokens and as a share of the total, where latency is high enough that it would rather grep, what the ledger
saved, which pairs of calls follow one another (`where` then `show`), and which
questions it asked twice.

## Self-improvement: `sgx improve`

`sgx usage` answers how sgx was used. It cannot answer what the agent did
*instead* — an agent that never calls sgx looks perfect there. That answer is in
the agent's own transcript, which Claude Code, Codex, opencode (its SQLite store) and
fx (its session event logs) all write to disk: every `grep -rn`, every
`cat src/foo.ts`, with the size of the result it received. Every budget row is per
agent, so a leak on one agent shows up on its own; the PATH shims' log covers fx
under the harness, which saves no session.

`sgx improve` joins the two (`docs/improve.md`), ranks what is worth changing,
and with `--apply` rewrites the guidance the next session is given.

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

Shell reads of another repository that no tool covers come back as a `reach`
finding naming the fix, e.g. `sgx repo add ../jev-lang`.

A call counts as *displaced* only when sgx indexes the file and has a tool for
the question. A grep outside the repository, a read of something nothing indexed,
a `| grep` filtering another command's output: all left alone, because a wrong
accusation teaches an agent to distrust the report.

`--apply` writes `.sgx/instructions.md` — one generated block, regenerated in
full each time, capped at 1,200 characters:

```text
<!-- generated by `sgx improve --apply` · 2026-09-20 · do not edit -->
Learned in this repository from 10 sessions:

- Do not read a source file whole to find something in it: 196 whole-file reads here cost ~152k tok. `show` / `outline` answer the same question.
- Do not grep this repository: 145 searches here cost ~37k tok. `where` / `find` answer the same question.
- `impact` keeps failing with: impact needs a target (handle, path#name, name or file) or diff=true
```

Two readers pick it up, both already places an agent is told about sgx: the MCP
server appends it to its `instructions`, and `sgx hook session-start` prints it
under the repo map for clients that do not read them (not under Claude Code). That is the loop — measure the workaround, then change the
instruction that allowed it.

Flags: `--since 24h|7d`, `--apply`, `--no-transcripts` (telemetry only), `--json`.
Transcripts are read, never written, and nothing read ever leaves the machine.

## hunt: find the code behind a symptom

`sgx hunt "<symptom>"` locates the code that explains a failure. The graph
proposes the candidates, a [Jev](https://jevlang.sh) policy ranks all of them in
one request, and a deterministic bisect over the tests that cover them narrows
the set. It reads, and it runs tests; it never edits. The design is in
[docs/jev-harness.md](docs/jev-harness.md).

```text
$ sgx hunt "bisect.test.ts fails: 'a lone candidate has the whole margin' — expected 1, received 0"
hunt · bisect.test.ts fails: 'a lone candidate has the whole margin' — expected 1, received 0
  24 candidates (+498 dropped) · 33 probes available · epoch 289 · judged by typesafe/jev-1.13.0 · 2 requests
  the prior's request: ~11,020 tokens, ~$0.0005

   91%  margin                       src/loop/bisect.ts:131  case · tested · changed
    1%  update                       src/loop/bisect.ts:72  tested · changed
    1%  normalize                    src/loop/bisect.ts:42  tested · changed

  probes
   ✗ src/loop/bisect.test.ts::a lone candidate has the whole margin reproduced · 0 ms · covers 1

  culprit margin src/loop/bisect.ts:131 (@dxxp9)
  a failing probe covers this candidate alone
```

**Quote the failing test.** A symptom that names a case is the sharpest evidence
there is: the symbols that case touches become the strongest candidates, and the
probe it names is taken as already failing — it is never re-run, and it settles
that hunt for free. Everything else is ordinary: what the working tree changed,
what a stack frame names, what those call. Prose and data files are dropped, and
each candidate carries its clipped source, its covering tests, its `check` drift
and its churn.

**Probes are test cases, not test files.** The graph's `tests` edges are
file-level, and a probe covering every candidate teaches nothing, so each test
file is split into its cases by reading it, and the candidates are attributed to
a case through the `refs` the indexer already recorded. The whole file survives
as a probe only for candidates no case claims. Which probe runs next is
arithmetic — the highest expected information gain, Bayes update with an explicit
false-negative rate — so the search is deterministic and replayable.

**The verdict is a policy, asked after every probe.** `sgx-verdict` answers
*probe again*, *accept*, or *hand it over*; `sgx-locate` decides whether the
symptom is usable at all, and asks a question when it is not:

```text
$ sgx hunt "it feels slow"
  question What actually went wrong — the error message, the wrong value, the
           failing test's name, or the command you ran?
  answer it with: sgx hunt --answer "<your answer>"
```

Evidence comes before a verdict: while a probe can still teach something, it
runs. A leader is named only when it is clear of the runner-up and the judge says
the transcript singles it out — otherwise the hunt hands over its best candidate
and its transcript rather than guessing.

### What it measured

Six one-line regressions were seeded into this repository's own source, each
breaking a test that covers it, and hunted with the working tree already dirty
(~500 changed symbols). `bun run scripts/bench-hunt.ts` re-runs it; every
mutation is restored in a `finally`.

| arm | culprit ranked first | in the top three | named, and right | named, and wrong | requests | per case |
| --- | --- | --- | --- | --- | --- | --- |
| the whole loop | 5/6 | 6/6 | 5 | **0** | 2.5 | 0.7 s |
| no judge at all | 5/6 | 5/6 | 2 | 0 | 0 | 4.4 s |
| whole-file probes | 3/6 | 6/6 | 0 | 0 | 5.0 | 1.9 s |

Case-level probes are what let it name anything: with file-level probes nothing
could be isolated, so every hunt escalated. The judge is what makes it *cheap* —
two requests and under a second, against four seconds of probing without one.
Six cases is a demo, not a calibration set.

### Which commit introduced it

`--since <ref>` bisects history instead of code. `git bisect` searches every commit
in a range; sgx knows which files could explain the symptom, so the range is
filtered to the commits that touched them *before* the search starts.

```text
$ sgx hunt --since HEAD~8 "analysis.test.ts fails: 'check --all on the clean fixture'"
blame · analysis.test.ts fails: 'check --all on the clean fixture'
  2 commits since HEAD~8 touching 4 candidate files · judged by jev-1.13.0 · 2 requests

   50%  378762e6   feat: usage telemetry and improve command            TimMikeladze
   50%  4757ee4d   feat: remote sources, fx wiring, sharper resolution  TimMikeladze
```

Eight commits, two worth testing. Each probe is a checkout in a temporary
worktree — the repository's own working tree is never touched — running only the
test that covers the symptom. Testing commit *i* and reproducing the failure
implicates every commit up to *i*, which is a set, so the same Bayes update from
the code bisect turns into a bisect over history; a judged prior only changes
where the first checkout lands, and the search stays correct whatever it says. A
test that did not exist yet is skipped rather than counted as evidence, and when
the oldest commit in the range ends up leading, the report says the cause may
predate `--since`.

### It learns from its own runs

Every hunt appends to `.sgx/hunts.jsonl`; `--label` says what it actually was.

```text
$ sgx hunt --label @dxxp9        # or --label none when the culprit was not on the list
$ sgx hunt --stats
hunt stats · 38 labelled, 2 waiting for a label

   54%  the culprit led the final belief (of 37 hunts whose culprit was on the list)
   73%  it was in the top three of the prior
    10  named and right
     0  named and wrong
    28  escalated (1 where the culprit really was not on the list)

  probe rates
   miss  0.70  40 probes covered the culprit
   flake 0.00  32 did not
   measured

  calibration of the prior
   suspect  n=912  ECE 0.228  Brier 0.103
```

Those rates are then the ones the hunt uses. The guessed 0.15 was wrong by a
factor of four: a probe that covers the culprit passes 70% of the time, because
referencing a symbol is not exercising the broken path. `sgx hunt --tune` replays
the recorded verdicts under every threshold combination — jev's own decide-time
overrides, so nothing is re-asked — and prints what the evidence says the
thresholds should be.

### Guards

Running a probe is a side effect in someone's repository, so it is a declared Jev
action rather than a bare call. The dispatcher claims each probe once per epoch
(the same test over the same code is the same observation, and the claim is a row
in `.sgx/journal.db`, so a second process reuses it instead of re-running),
counts it against a daily budget, and implements `--dry-run` itself. Candidate
source is redacted before it leaves the process — emails, keys, cards, numbers —
with jev's named redactors; the loop keeps the unredacted text for itself.

| flag | |
| --- | --- |
| `--seed a,b` | extra starting points: handles, `path#name`, names or files |
| `--rounds n` | most probes to run (default 6) |
| `--probe "<cmd> {file} -t {test}"` | the probe command; detected from the repository otherwise |
| `--dry-run` | rank, and report the probe it would run next, without running it |
| `--no-cases` | probe whole test files only |
| `--provider/--model/--effort` | route the questions through jev's provider spine (claude, codex, fx) |
| `--max-tokens n` | refuse to send a request estimated above this; drop to facts only |
| `--no-judge` | facts only: nothing is asked of a model |
| `--answer`, `--label`, `--stats`, `--tune` | resume a question, label a hunt, read the history |
| `--schema` | the probe action as JSON Schema, with the `jev/*` safety rules it carries |

Without a TypeSafe key (`$SGX_TYPESAFE_API_KEY` or `$TYPESAFE_API_KEY`) a hunt
still runs: it ranks on the graph alone, says `facts only: no judge answered`,
and escalates rather than naming anything — though on the benchmark above it
still put the culprit first five times out of six. It needs `jevlang`, the
portable Jev engine, vendored at `vendor/jevlang` and refreshed from the
sibling JevLang checkout with `bun run sync:jevlang`.

## loop: from a symptom to a verified fix

`sgx loop "<symptom>"` takes the next step: locate, route, let an agent fix it in
an isolated worktree, run the covering tests, and decide.

```text
$ sgx loop --target "src/slug.ts#slug" "slug.test.ts fails: 'drops punctuation' — expected 'hello-world'"
loop · slug.test.ts fails: 'drops punctuation' — expected 'hello-world'
  slug  src/slug.ts:2 · light tier · 2 requests

  ✓ attempt 1 · light · claude · 1 file
    Fixed the 'drops punctuation' test failure. `slug` used to only swap single spaces for hyphens…
    tests pass — accept

  fixed on sgx/fix-muag33yg
   src/slug.ts | 2 +-
   1 file changed, 1 insertion(+), 1 deletion(-)

  land it with: git merge sgx/fix-muag33yg
```

**Your working tree is never touched.** The work happens in `git worktree` on a
branch of its own, the branch is committed only when the loop accepts, and
merging it stays your decision. A branch that was not accepted is deleted.

**The tier comes from the graph, not from a guess.** `jev-ship`'s route policy
asks a model how much of the codebase a task touches and whether a mistake would
be dangerous; sgx counts the callers and the caller files with `impact()` and
reads the risk the semantic layer already scored, so those are facts and the tier
is arithmetic over them. Two questions are left, because no graph can answer
them: whether doing the work would itself reach outside the repository — deploy,
publish, spend, use real credentials — which sends it to a person whatever the
tier would have been, and whether the brief says what the code should do instead
of what it does now, which asks you rather than guessing.

**The loop runs the checks; the worker's summary is one input, never the
verdict.** `sgx-finish` reads whether the covering tests pass, whether the change
left new `check` drift, and how many files actually changed, beside the worker's
own words. A retry carries what failed into the next brief, and a second attempt
climbs the tier — expensive models are used where a cheaper one demonstrably
failed, not on a guess about difficulty. A symbol nothing covers is never
accepted, because nothing could check it.

**The brief is `sgx context`, deduped across attempts.** What the worker is given
is a budgeted, ranked pack around the target — its source, the callers that
matter, the tests that cover it — built by the same packer `sgx context` uses,
with documentation dropped because a worker about to edit wants functions, not
headings. One session ledger lives for the whole run, so a second attempt is
told `≡ unchanged since sent` instead of being resent a body it already holds.

**A retry is a hunt, not a re-prompt.** When an attempt leaves the tests failing,
the failure goes back through `sgx hunt` as a symptom — the failing case is
quoted in it, which the hunt takes as free evidence — and the next brief carries
ranked suspects with the tests that separate them. The defect is not always where
the brief started.

**A worker that failed after it may have edited is never retried.** jev marks
such a failure `mutated` (fx does on every timeout), and its rule is that the
directory is never handed to another provider. The loop stops there, commits
whatever the worker left as `wip:` and keeps the branch, because that is the one
failure worth looking at.

Workers run through jev's provider spine, so `--provider claude|codex|fx` and
`--model`/`--budget` reach a CLI by capability; the effort sent is the tier's and
is never quietly lowered — except where a provider advertises none at all, as fx
does, where the tier reaches it as the tier and the model is the only dial.
`--dry-run` prints the brief it would send and calls nobody.

`sgx loop doctor` answers the question everyone asks first: which providers are
ready, which are logged out, what fx's version and billing mode are, which one
the next worker would run on — and what the workers so far have cost, in the
three buckets a provider can report. They are never added together: a
subscription call has no dollar value and fx reports no price at all, so none is
invented for it.

```text
$ sgx loop doctor
loop doctor · 3 providers discovered
  ✓ claude   ready        v2.1.278 · billing subscription · effort low/medium/high/xhigh/max · ≤2 at once  ← the next worker
  ✓ codex    ready        v0.155.1 · billing subscription · effort minimal/low/…/ultra · ≤4 at once
  ✓ fx       ready        v0.0.10 · billing unreported · no effort levels · ≤2 at once

  0 worker runs recorded · 0 accepted
```

### Many tasks at once

`sgx loop tasks <file>` takes one task per line — `<ref> :: <symptom>`, or just a
symptom — gives each a worktree, and decides what may run beside what from the
graph rather than by asking a model. A task's footprint is its file, the tests
that cover it, and `impact() ∩ cochangeOf()`: the dependants that history says
actually change *with* it. Tasks whose footprints are disjoint run in parallel;
tasks that overlap run in sequence, each worktree cut from the branch before it,
so the second builds on the first instead of conflicting at merge time. Each
accepted task is one commit on a branch of its own, and nothing is merged.

```text
$ sgx loop tasks tasks.txt --plan
loop tasks · 3 tasks in 2 groups · 2 at once · 0 requests

  … margin returns 1 for a single candidate
      margin src/loop/bisect.ts:148
      group 1 · 6 files in its footprint · overlaps #3

  … fmtTokens prints the wrong unit
      fmtTokens src/render/tokens.ts:5
      group 2 · 6 files in its footprint · no overlap
```

The intersection is the point, and it was measured: `impact()` alone reaches most
of a cohesive module — 23 to 33 files here — and declares every pair of tasks a
conflict. Intersected with co-change it is 6, and two defects in `bisect.ts`
serialize while one in `tokens.ts` runs beside them.

**A worker in a worktree can still reach sgx.** Three things stand between a
worktree and the index, and the loop handles each:

- `.mcp.json` and `AGENTS.md` are usually untracked, so a checkout of HEAD does
  not have them. They are copied into the worktree for the run and removed before
  anything is staged, so the branch carries the fix and nothing else.
- fx keys MCP trust by absolute workspace path, so a worktree is a workspace it
  has never been told to trust. The loop runs `fx mcp trust approve sgx` there
  before an fx worker starts, and takes that trust back afterwards, because fx
  can disable a workspace but cannot forget one. `sgx init --global` avoids the
  question entirely: a server in `~/.fx/mcp.json` is profile-scope and needs no
  trust anywhere.
- The worktree carries no `.sgx/`, and does not need one — sgx indexes it from
  scratch in well under a second, and handles are stable across that index, so a
  handle written into the brief resolves there.

## build: a brief to a branch of commits

`sgx loop` is one defect. `sgx build "<brief>"` is the same machinery made
generic: a planner turns the brief into a task graph, each task runs a **flow**
of named stages in a worktree of its own, the orchestrator runs **your** checks,
and each accepted task is one commit that the run branch takes in — so task four
sees tasks one to three. The working tree and `main` are never written.

```text
$ sgx build "add a slug helper and use it in the router" --plan
2 tasks, 2 at a time

t1  add slug()
    feature  src/slug.ts, tests/slug.test.ts
    touches src/slug.ts, tests/slug.test.ts
t2  use slug() in the router
    code  route — src/router.ts:42
    after t1
    touches src/router.ts, tests/router.test.ts

flow: route → hunt → context → work → verify → finish → commit
checks: tests, drift  ·  human: none
```

Three things make it more than a loop over `sgx loop`:

- **Work that has no symbol yet is ordinary work.** A task names either a symbol
  the graph already holds or the files it owns, so creating a module and its test
  is a task like any other — and the test it declares is what verifies it.
- **The schedule is a fact.** Dependencies serialize tasks, and so does a shared
  footprint (`impact() ∩ cochangeOf()`, plus declared files). Everything else runs
  in parallel. Accepted work joins the run branch one task at a time: a
  fast-forward, or a `merge-tree` merge made without a checkout.
- **It finishes without you.** When `sgx-finish` says a question needs an owner,
  `sgx-owner` decides whether the harness may decide: an engineering detail is
  answered by the `owner` agent and the assumption is written to the inbox, while
  a product, costly or outward decision waits there for a person. Other tasks keep
  running either way.

Everything above is configured in three layers — `~/.sgx/harness.json` (yours, everywhere),
`sgx.harness.json` at the repo root (the team's, committed) and `.sgx/harness.json` (this machine's,
gitignored) — then the environment, then flags. Nearer wins; objects merge key by key, lists are
replaced whole. `sgx build init` writes the project one, `--local` or `--global` the others, and
`--no-global` leaves your preferences out of a run:

```json
{
  "human": "none",
  "attempts": 3,
  "parallel": 2,
  "flow": ["route", "hunt", "context", "work",
           { "stage": "command", "name": "format", "run": "bun run format" },
           "verify", "review", "finish", "commit"],
  "checks": [
    { "kind": "command", "name": "types", "run": "bun run typecheck" },
    { "kind": "tests" },
    { "kind": "drift" }
  ],
  "agents": { "worker": { "provider": "fx" }, "review": { "provider": "claude" } },
  "tiers": { "deep": { "model": "opus", "effort": "high" } }
}
```

A flow entry is a stage name or an object; `command` stages need no code at all.
Checks are run by the orchestrator, never by the worker: a command line, the
covering tests, or `sgx check`'s contract drift, each restrictable by task kind and
each optionally non-blocking.

**Flows compose.** Three stages take flows, and all three share the task's
context — one worktree, one brief, one set of checks:

```json
{
  "flow": ["route", "context", { "stage": "flow", "use": "build" }, "finish", "commit"],
  "flows": {
    "build":   [{ "stage": "loop", "use": "attempt", "max": 3 }],
    "attempt": ["work", { "stage": "command", "run": "bun run format" }, "verify"]
  }
}
```

`flow` runs a named flow, `loop` repeats one until the checks pass (a sub-loop:
no new brief, no new route, no new attempt), and `spawn` runs sub-tasks inside
one task — each with its own brief and acceptance, all under the parent's single
commit. A second edit inside one attempt gets its own idempotency claim, so a
sub-loop's second round is never a replay of the first.

**Which model does what** is resolved per field, in one order:
`agents.<role>` → `tiers.<tier>` → `tiers.<tier>.kinds.<kind>` → environment → the flow step's own
fields → `--provider/--model/--budget`. A tier can raise the model without disturbing the provider
a role chose, `"kinds": {"docs": {"provider": "codex"}}` is the exception a repo keeps making, and
`{"stage": "work", "model": "opus"}` binds to one step. Unset fields stay unset and jev routes them
by capability; exact model and effort are sent or rejected, never quietly lowered.

```text
$ sgx build agents
                      provider            model                 effort            budget

  workers
  light               fx (role)           —                     low (tier)        —
  standard · docs     codex (kind)        gpt-5.6-sol (kind)    medium (tier)     —
  deep                claude (tier)       opus (tier)           high (tier)       $6 (tier)
```

**Plugins are how you write a `jev-ship` or a `jev-port` on this.** A plugin adds
stages, presets, planners, and run-level `prepare`/`report` hooks with a directory
of their own — nothing else, because nothing else was needed:

```ts
export default definePlugin({
  name: "acme",
  stages:   [{ name: "stamp", async run(ctx) { return { status: "ok" }; } }],
  presets:  { acme: { description: "…", config: { flow: ["stamp", "work", "verify", "finish", "commit"] } } },
  planners: { acme: (ctx) => tasksFromTheGraph(ctx.graph) },
  prepare(ctx) { /* survey */ }, report(ctx, run) { return "what it proved"; },
});
```

```text
$ sgx build presets
presets
  ship  plan → route → work → verify → review → finish → commit, with a typecheck
  fix   one defect: locate, route, bisect on retry, verify, decide
  port  one task per file in scope, in dependency order, verified against the tests that already cover it

plugins
  ship  jev-ship's shape: a planned task graph, a reviewer before the decision, one commit per task
  port  port or migrate files with their existing tests as the oracle; the plan comes from the graph
      planners: port  ·  prepare  ·  report

stages: command, commit, context, finish, flow, hunt, loop, review, route, spawn, verify, work
```

The `bun-app` preset is the other kind of plugin: a *prompt*, turned into a loop. The stack rules
become a scaffold that is written rather than generated (eleven files, identical every run, no
tokens); the file layout becomes the task graph — `scaffold → schema → server → ui → style` plus a
README; the standards are sliced so the server task never receives the design bar; and "verify it
yourself" becomes `typecheck`, `build` and `tests` checks the orchestrator runs.

```text
$ sgx build "a notes app with tags" --preset bun-app
```

It builds a *new* project, so the preset is `greenfield: true`: every task worktree is cut from an
empty commit made in this repository rather than from `HEAD`. The scaffold therefore owns
`package.json` and `tsconfig.json` even when the run is started from inside another project, and
the checks run against the app's manifest instead of the host's. The work is still ordinary git —
`sgx/run-<id>` is a branch here, and `git switch` shows only the new app. The scaffold stage is the
backstop: a directory that already holds someone else's `package.json` stops the task with that
sentence rather than interleaving two projects.

Bun + `Bun.serve`, Vite, Drizzle over `bun:sqlite`, plain HTML/CSS and TypeScript modules. Type
safety is structural: `src/db/schema.ts` is the only place a shape is written, rows are inferred
from it, `src/shared/api.ts` is the one contract both sides import, and `tsc --noEmit` is a check
rather than an instruction. The shell was verified by running it — install, type-check, build,
`drizzle-kit push`, a typed insert and select, and a live request — which is what found that
`@types/bun`, `skipLibCheck` and `better-sqlite3` are all load-bearing.

A **profile** is the other axis. A preset says *how* a run works — the flow, the checks, the
planner. A profile says *who does the work*: which provider, model and effort each role and tier
asks for. They are orthogonal, so `--preset ship --profile codex` is a sentence rather than a
special case, and moving a whole run onto another CLI is one word rather than an edit.

```text
$ sgx build profiles
```

Nine ship with it: `claude`, `codex`, `fx`, `opencode` and `glm` put one provider everywhere;
`mixed` has claude plan and write, codex take the deep tier and fx take the light one; `cross`
makes the reviewer someone other than the author; `cheap` stays on claude with sonnet at low/medium
for routine work and opus at medium only for the deep tier and the plan; `frugal` keeps the routine
tiers on opencode and pays only for the deep one. A repository adds its own under `profiles` in `sgx.harness.json`, in the
same shape, and a name it uses replaces a built-in.

A profile is only `agents` and `tiers` — the two keys the resolver already reads — so it adds no
registry: jev still owns discovery, and a profile naming a CLI jev has no command for fails there,
by name. It is also only a *default*: the repository's own settings, `SGX_PROFILE`, `--provider`
and `--model` all beat it, field by field. `"effort": null` is the one subtlety, and it is load
bearing — it asks for no effort at all, because jev refuses an effort a provider does not advertise
rather than quietly approximating it, and fx, opencode and GLM-backed CLIs advertise none.

The `port` preset is the argument in miniature. jev-port asks an agent what to
port and in what order; sgx knows. The survey reads the files in scope, what
covers each and which of them call which, and the planner emits one task per file,
**callee before caller**, each carrying its own covering tests as the oracle — the
whole plan for zero tokens:

```text
$ sgx build "port these to a pure style" --preset port --files "src/loop/bisect.ts" --files "src/loop/probes.ts" --plan
2 tasks, 2 at a time

port-src-loop-bisect-ts  port src/loop/bisect.ts
    feature  src/loop/bisect.ts, src/loop/bisect.test.ts, src/loop/blame.test.ts, …
port-src-loop-probes-ts  port src/loop/probes.ts
    after port-src-loop-bisect-ts
```

```text
$ sgx build "…"                    # plan, work, verify, commit
$ sgx build --tasks tasks.txt      # skip the planner
$ sgx build "…" --dry-run          # every task's brief, no worker called
$ sgx build agents                 # who serves each role and tier, and why
$ sgx build runs                   # the runs on disk
$ sgx build inbox                  # the questions, and how each was settled
$ sgx build answer q-1 "metric units" && sgx build --resume <run>
```

A run keeps `state.json`, `log.jsonl` and `inbox.jsonl` under
`.sgx/harness/<run>/`, so `--resume` restarts with accepted tasks skipped and
jev's claims mean an interrupted attempt is never paid for twice.
`docs/harness.md` is the whole design.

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

## Claude Code, Codex, fx and opencode

`sgx init --claude` merges `.mcp.json` and `.claude/settings.json` in the
indexed repository, using the absolute running binary path (or Bun plus the
source entry). Existing entries survive; running it again is idempotent. Nothing
under `$HOME` is touched unless you ask for it with `--global`.

- `sgx hook session-start` is installed for `SessionStart` from every source.
  It emits the routing lines, then the repo map at ≤750 estimated tokens (half of
  `sgx map`'s; `SGX_START_MAP_BUDGET` overrides it, and `0` leaves the map out),
  plus open errors. Under Claude Code, which reads the MCP server instructions, the
  routing lines and learned guidance are left out, because they would arrive twice.
  If the MCP server is indexing at the same moment and the database is locked, the
  map from the last index is printed. On
  `source: "compact"`, it resets the ledger because the previous bodies were
  removed from the model's context.
- `sgx hook post-edit` is installed for `PostToolUse` with matcher
  `Edit|Write|MultiEdit`. It reads hook JSON on stdin, reindexes the given file,
  checks it against HEAD, and prints nothing when clean. Paths outside the
  indexed repository are ignored.
- `sgx hook pre-edit` is installed for `PreToolUse` on `Edit|Write|MultiEdit`, and
  `sgx hook post-read` for `PostToolUse` on `Read`. They push what an agent never asks
  for: before an edit, the symbol under it with its callers (and their confidence), the
  tests that cover it and the files that change with it, in at most five lines, once
  per body per session; after a read, the closest covering test and the strongest
  caller of that file with their symbol names, so the next read is often not needed.
  Both stay silent for files the graph does not know. The prefetch records what it
  named and counts later reads of those files, the measure of whether it guesses well.

```text
$ sgx hook pre-edit   # stdin: Claude Code's PreToolUse JSON for an Edit of cachedRoute
sgx: before editing cachedRoute (src/semantic/route.ts:107)
callers (2): answerWhere src/semantic/answer.ts:118 · routeConcepts src/semantic/route.ts:151 ~0.90
tests: src/semantic/route.test.ts src/semantic/semantic.test.ts
```

- `sgx hook post-shell` is installed for `PostToolUse` and `PostToolUseFailure` on `Bash`. When a
  line meant to run sgx never launched it (`no such file or directory`, `command not found`), it
  names the error and the inline form to retry, so the agent does not fall back to grep, and logs
  it for `sgx improve`'s `launch` finding. Commands
  sgx gives an agent read plain `sgx …` whenever the `sgx` on PATH is this same sgx.

Claude Code defers MCP tools behind `ToolSearch`, and an agent that starts without them loaded
greps. So the server marks `find`, `search`, `outline` and `show` with `_meta["anthropic/alwaysLoad"]`
(every install, wired or not, gets them at session start); the rest load on first use. `sgx init`
no longer writes a server-wide `"alwaysLoad": true` and removes one an earlier version wrote: it
loads all of sgx's tools and overrides those marks, ~1.5k tok more per session (docs/ab.md). An
explicit `false` stays. The `AGENTS.md` block for fx, opencode and
Codex tells a client that defers tools to load them before its first search.

Both read stdin the way the agents write it: the JSON arrives and stdin closes.
A caller that leaves stdin open instead — a shell pipeline, or running the hook by
hand — is waited on for two seconds and then treated as sending no input, so a
hook never hangs the turn it was meant to inform.

First lines of the session-start output:

```text
$ sgx hook session-start
sgx indexes this repo — prefer its MCP tools (where, find, outline, show, context, impact) over grep, find and whole-file reads.

repo map · ~363/750 tok · 25 files · 25 symbols · epoch 2

entry: go/cmd/main.go · py/app/service.py · src/cli.ts
```

After the signature edit above, post-edit received
`{"tool_name":"Edit","tool_input":{"file_path":"<fixture>/src/auth/login.ts"}}`
on stdin and produced this real response:

```text
$ sgx hook post-edit
{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"sgx check src/auth/login.ts\nwarn signature-changed src/auth/login.ts:17 @twtp1 login: signature changed (was login(user: User, opts: LoginOpts = {}): Session; now login(user: User, opts: LoginOpts = {}, required: boolean): Session); 2 call sites in unchanged files: src/cli.ts:5, tests/login.ts:4\n0 errors · 1 warning · 0 info"}}
```

### The guard and the trace

sgx's routing rule — ask the graph, not grep — also ships *enforced*. `sgx init` installs a guard
for each agent: a `PreToolUse` hook for Claude Code and Codex, a plugin for opencode. A search, list
or read over code sgx has indexed is blocked — judged segment by segment, so a grep chained beside
`git status` or a test run is still a grep — and the agent is told the sgx equivalent and the CLI
form that always gets through; edits, tests, git, dependencies, short docs and plain reads of
config are never touched (a search or listing of JSON, YAML or TOML is redirected like code). A Markdown document over 200 lines is read by section: `cat README.md` points at
`outline README.md` then `show @section`, and a grep of it at `search`. A whole-file `Read` of a long
indexed file is denied with the file's outline in the reason, so the next call is a ranged `Read`
(enough before an `Edit`) or a `show`. So is a range wider than 250 lines, or one with no end: that
is a whole-file read in two arguments. `find … -exec` is judged by the command it runs. A path in another repository registered with `sgx
repo add` (and indexed) is guarded, and answered by `search`, `show` and `outline`, from that
repository's graph.

fx, harness workers and any other shell-driven agent, which expose no hooks, get the guard through
PATH shims: `sgx shims` writes `grep rg cat sed head tail find ls` wrappers into `.sgx/bin` that ask
the guard before running the real binary — but only under `SGX_AGENT=1`, so your own shell is never
affected. The harness puts them in front of its workers; `sgx init --fx` writes them and prints the
launch line (`SGX_AGENT=1`, `.sgx/bin` first on PATH, and `ZDOTDIR`/`BASH_ENV` pointing at
`.sgx/zsh`, so the wrappers stay first when fx's shell sources your `.zshrc`). docs/fx-testing.md has
how fx is tested without spending credits: a scripted fake fx, recorded session logs, and one
opt-in live run (`SGX_LIVE_FX=1`). Each decision is logged to
`.sgx/shims.jsonl`, which `sgx improve` tallies per agent. `SGX_GUARD=nudge`
turns blocks into advice, and `SGX_GUARD=off` turns the guard off.

```text
$ grep -rn preTool src/claude
PreToolUse:Bash hook error: sgx indexes this code: use its search preTool (any text, code and docs)
or find preTool (a name) instead … or run the CLI through the shell: `sgx search preTool`.
```

`sgx trace on` names every sgx call in the agent's own UI, with what it returned — instead of a
bare "Calling sgx…" — and logs it to `.sgx/trace.log` (`sgx trace tail`). docs/guard.md has the
full decision table.

### Every repository at once

`sgx init --global` writes the same wiring to the agent's own configuration instead of
to a repository, so every repository you open is indexed and routed through sgx with no
per-repo `sgx init`:

| Agent | File | What is merged |
| --- | --- | --- |
| Claude Code | `~/.claude.json` | `mcpServers.sgx`, at user scope |
| Claude Code | `~/.claude/settings.json` | the `SessionStart` and `PostToolUse` hooks |
| Codex | `~/.codex/config.toml` | `[mcp_servers.sgx]` and the same two hooks |
| fx | `~/.fx/mcp.json`, `~/.fx/AGENTS.md` | the server, and the block that stands in for the hooks fx has no place for |
| opencode | `~/.config/opencode/opencode.json`, `~/.config/opencode/AGENTS.md` | the server, and the same shared block |

`--global` with no agent flag wires all four; `sgx init --global --codex` wires only
Codex. The merge rules are the repo-local ones exactly: never overwrite, never reformat,
an existing `sgx` entry left as it is, and a malformed file aborts with nothing written.

The hooks installed this way carry `--git-only`, because a global hook fires wherever an
agent starts — including `$HOME` and scratch directories. With it the hook exits silently,
printing nothing and creating nothing, unless the directory is a git repository or already
has a `.sgx/`. `SGX_DISABLE=1` in the environment turns sgx off anywhere. Details in
[docs/global-install.md](docs/global-install.md).

```text
$ sgx init --global
initialised .sgx/ in /tmp/sgx-mini-iEgWrz · up to date · 26 files · 51 symbols · 68 edges · epoch 3 · 89 ms
~/.claude.json: added mcpServers.sgx → /Users/tim/workspace/sgx/dist/sgx mcp
~/.claude/settings.json: added hooks.SessionStart → /Users/tim/workspace/sgx/dist/sgx hook session-start --git-only
~/.claude/settings.json: added hooks.PostToolUse (Edit|Write|MultiEdit) → /Users/tim/workspace/sgx/dist/sgx hook post-edit --git-only
~/.codex/config.toml: added mcp_servers.sgx → /Users/tim/workspace/sgx/dist/sgx mcp
~/.codex/config.toml: added hooks.SessionStart → /Users/tim/workspace/sgx/dist/sgx hook session-start --git-only
~/.codex/config.toml: added hooks.PostToolUse (apply_patch|Edit|Write|MultiEdit) → /Users/tim/workspace/sgx/dist/sgx hook post-edit --git-only
~/.fx/mcp.json: added mcpServers.sgx → /Users/tim/workspace/sgx/dist/sgx mcp
~/.fx/AGENTS.md: added the sgx block (repo map and check, which fx and opencode have no hook for)
~/.config/opencode/opencode.json: added mcp.sgx → /Users/tim/workspace/sgx/dist/sgx mcp
~/.config/opencode/AGENTS.md: added the sgx block (repo map and check, which fx and opencode have no hook for)
note: global hooks carry --git-only — they stay silent outside a git repository
```

### Codex

`sgx init --codex` writes the same wiring to `.codex/config.toml`, the
project-scoped configuration Codex reads after `~/.codex/config.toml` — which sgx
never touches. Codex uses the same hook contract as Claude Code: the same stdin
JSON, the same `hookSpecificOutput.additionalContext` on stdout. One hook
implementation serves both, so Codex gets the orientation and the edit-time guard,
not only the tools.

Three things differ, and the installer handles all three: the file is TOML, MCP
servers live under `[mcp_servers.<id>]`, and Codex's edit tool is `apply_patch`,
so the `PostToolUse` matcher names it alongside Claude's `Edit|Write|MultiEdit`.
Merging appends the missing blocks rather than reformatting the file, so comments
and ordering survive; an entry already running `sgx hook <sub>` is left alone
however it was written.

```text
$ sgx init --codex
initialised .sgx/ in /tmp/sgx-mini-0kPqa2 · indexed 23 of 23 files (+23 ~0 -0) · 23 files · 44 symbols · 68 edges · epoch 1 · 98 ms · history mined
.codex/config.toml: added mcp_servers.sgx → /path/to/dist/sgx mcp
.codex/config.toml: added hooks.SessionStart → /path/to/dist/sgx hook session-start
.codex/config.toml: added hooks.PostToolUse (apply_patch|Edit|Write|MultiEdit) → /path/to/dist/sgx hook post-edit
```

```toml
[mcp_servers.sgx]
command = "/path/to/dist/sgx"
args = ["mcp"]
startup_timeout_sec = 30

[[hooks.PostToolUse]]
matcher = "apply_patch|Edit|Write|MultiEdit"

[[hooks.PostToolUse.hooks]]
type = "command"
command = "/path/to/dist/sgx hook post-edit"
statusMessage = "sgx check"
```

### fx

`sgx init --fx` wires [fx](https://fx.sh) 0.0.7 or newer, which reads the repository's own
`.mcp.json` — the same file `--claude` writes, under the same `mcpServers` key,
which fx takes as an alias of its canonical `mcp` map. So the tools need no second
entry: `sgx init --claude --fx` writes one server and both agents use it.

fx has no command hooks. Its lifecycle hooks — `PreToolUse`, `Stop`,
`PostTurnEnd`, `AttentionRequired` — are in-process handlers registered through
libfx, not commands named in a configuration file, so there is nowhere to install
`sgx hook session-start` or `sgx hook post-edit`. What those hooks do
automatically becomes an instruction instead: `--fx` appends a marked block to
`AGENTS.md`, fx's project instructions, carrying the routing line and the two
commands that stand in for the hooks. That depends on the model following the
line, which is weaker than a hook, and it is the most fx allows today.

```text
$ sgx init --fx
initialised .sgx/ in /tmp/sgx-mini-iEgWrz · indexed 23 of 23 files (+23 ~0 -0) · 23 files · 44 symbols · 68 edges · epoch 1 · 77 ms · history mined
.mcp.json: added mcpServers.sgx → /Users/tim/workspace/sgx/dist/sgx mcp
AGENTS.md: added the sgx block (repo map and check, which fx and opencode have no hook for)
note: fx (0.0.7+) leaves workspace .mcp.json servers untrusted — approve sgx once with `fx mcp trust`, or /mcp inside fx
```

```markdown
<!-- sgx:start -->
## sgx

sgx indexes this repo — prefer its MCP tools (where, find, outline, show, context, impact, hunt, status) over grep, find, ls and whole-file reads.

fx and opencode have no command hooks, so two things sgx does by itself under other agents are shell calls here:
run `/Users/tim/workspace/sgx/dist/sgx map` when a session starts, for the repo map, and `/Users/tim/workspace/sgx/dist/sgx check --file <path>` after editing a file.
<!-- sgx:end -->
```

The note matters: fx marks every workspace `.mcp.json` server pending, and a
pending server does not connect. Trust it once with `fx mcp trust` or `/mcp`
inside fx, or set
`enabledMcpjsonServers` in `~/.fx/settings.json` — which sgx never writes, the
same rule it follows for Claude Code and Codex. Once connected, fx puts the
server's `initialize.instructions` in front of the model, so the per-tool detail
arrives the same way it does everywhere else. `docs/fx.md` records what was
verified against the fx source.

### opencode

`sgx init --opencode` wires [opencode](https://opencode.ai), which reads MCP
servers from `opencode.json` at the repository root, under an `mcp` map whose
local entries carry one argv array rather than a command/args pair. A local
server there connects with no approval step, so there is no note to print.

Like fx, opencode has no command hooks: its lifecycle hooks (`session.created`,
`file.edited`, …) are in-process TypeScript plugin handlers, and nothing in the
config schema names a command to run on one. And opencode reads `AGENTS.md`
natively as its rules file, so `--opencode` appends the same marked block
`--fx` writes — one block serves both, and running both installers adds it
once. Weaker than a hook, and said plainly. `docs/opencode.md` records what was
verified against the opencode docs and config schema.

The guard is the exception: blocking needs no channel to the model, because a
plugin's `tool.execute.before` that throws stops the call and the error is what
the model reads. So `--opencode` also writes `.opencode/plugins/sgx.js`, which
asks `sgx guard` about each call and feeds sgx's own calls to `sgx trace`.

```text
$ sgx init --opencode
initialised .sgx/ in /private/tmp/sgx-mini-kYAiYc · indexed 1 of 1 files (+1 ~0 -0) · 1 files · 1 symbols · 0 edges · epoch 1 · 40 ms · history mined
opencode.json: added mcp.sgx → /Users/tim/workspace/sgx/dist/sgx mcp
AGENTS.md: added the sgx block (repo map and check, which fx and opencode have no hook for)
.opencode/plugins/sgx.js: wrote .opencode/plugins/sgx.js (guard before each tool call, trace after sgx's)
```

```json
{
  "mcp": {
    "sgx": {
      "type": "local",
      "command": ["/Users/tim/workspace/sgx/dist/sgx", "mcp"],
      "enabled": true,
      "timeout": 30000
    }
  }
}
```

The timeout is the 30 seconds the Codex installer also allows; opencode's own
default is five.

Any other MCP client works from the generic form above; without hooks you get the
tools but not the automatic orientation or the edit-time checks — though `sgx guard`
(JSON in, decision out) lets any wrapper enforce the routing rule.

### Auto mode (the default)

`sgx init --claude` wires Claude Code in **push mode**: hooks only, no MCP server, nothing ever
refused. The graph's answers arrive unasked — before an edit, the symbol's callers, covering tests,
co-change partners and the file's importers; after a read, the closest covering test and the
strongest caller — and the agent's own grep and Read run as written. Measured on payload (9,142
files, nine tasks): 81 turns against plain Claude's 89 at equal cost, where the same hooks with the
guard on cost 110 — a refused call is a turn spent, and unasked structure is not
(docs/superpowers/plans/2026-09-21-agent-harness.md §4).

`sgx init --claude --auto` adds the **guard** to that: sgx decides per session how much of itself
to show (docs/transparent.md):

- **Every session starts transparent,** adding nothing to the agent's context.
- **It turns wide** when the prompt asks about the whole repository ("every", "all the callers",
  "audit", "which modules…"), or once the agent has read 5 files or run 5 searches.
- **A wide session gets one note,** once: `sgx search`, `sgx outline` and `sgx show @handle`,
  through the shell. From then on, whole reads over 200 lines get the file's outline.

Those numbers were measured on small repositories in September 2026. At scale they reversed:
on payload (9,142 files, nine tasks, one run per arm) the guard cost turns *and* tokens, because
nine tenths of a run's tokens are the context re-read every turn, and each refusal is a turn:

| Wiring on payload | turns | tokens | cost |
|---|---|---|---|
| plain Claude Code | 89 | 2.68M | $1.67 |
| push (default) | 81 | 2.68M | $1.65 |
| auto: push + guard denying | 110 | 3.08M | $1.92 |
| push + guard nudging | 137 | 4.45M | $2.21 |

So the guard is a choice, not the default. `sgx init --claude --auto` installs it; a repository
remembers the mode it last chose in `sgx.json` (`"wiring": "auto"`), so a later `sgx init
--claude` without a flag repeats it. Classic mode, MCP tools plus routing and a repo map, measured
+17%, +13% and −11% on the small repositories; `sgx init --claude --classic` still installs it.
Switching modes rewrites the hooks in place and adds or removes sgx's MCP entry.
`init` never overwrites an sgx entry otherwise. After an upgrade or a moved checkout, `--reset`
first takes out every sgx hook, server and AGENTS.md block it finds, then writes them fresh. It
works with any agent flag and with `--global`, and leaves everything that is not sgx's alone.
The entry stays when fx is wired, because fx has no hooks and reads the same `.mcp.json`.

### Transparent mode

`sgx init --claude --transparent` is auto mode without the escalation. The agent never learns
sgx; it greps and reads as it always does, and sgx answers underneath:

- **Large Bash searches are rewritten.** A grep, rg or `git grep` over indexed code with more than
  40 hits (`SGX_TRANSPARENT_SEARCH_HITS`) becomes `sgx search` before it runs (Claude Code's
  `updatedInput`), with the same pattern, case, `-w`, `--include`/`-t` and `| head -N`. Smaller
  searches, and anything sgx cannot reproduce faithfully (`-l`, `-c`, `-v`, other pipes), run as
  written: on a narrow task grep's raw lines are what the agent needs.
- **A large built-in Grep in content mode is answered in its denial,** in the same turn. File
  lists, Glob, `ls` and `find` run: they are cheap already.
- **Reads:** whole files up to 400 lines run; a longer `Read` or `cat` gets the file's outline, and
  ranged reads follow the classic rules.

The same mode exists for opencode (`sgx init --opencode --transparent`: the plugin swaps the
command, and answers its grep) and fx (`sgx shims --transparent`: the wrappers print sgx's answer
with grep's exit codes). `sgx guard --transparent` returns `{"action":"rewrite","command":…}` for
any other client. Codex keeps the classic guard.

Measured (docs/transparent.md): transparent mode costs what plain Claude Code does on narrow
tasks (+1% and −5%) but 10% more on repository-wide questions, which is why auto mode escalates.

## Web UI: ui and demo

`sgx ui [--root <dir>] [--port <n>]` indexes, watches and serves the current
repository; with a scope flag (`--all`, `--project`, `--workspace`) it indexes,
watches and serves every repository in that scope behind one switcher. Port precedence is `--port`, then `$PORT`, then 4817, with fallback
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
| `/file/*` | File outline and source ladder, symbol links, imports/importers, the pull requests in flight on the file, tests and notes |
| `/graph` | Bounded Cosmos.gl symbol graph; seed, depth, limit and relationship filters in the URL; selection shows visible neighbours and file links |
| `/flow` | xyflow lenses over the same graph: an architecture map of module containers with imports and cycles, and a feature-flow pipeline staged from entry points; lens, expansion, seed and depth in the URL |
| `/modules` | Directory dependency matrix; rows depend on columns, cycles highlighted, click a count to see contributing edges |
| `/hotspots` | TanStack scatter chart and table; churn versus square-root complexity, square-root fan-in radius, directory colors and filters |
| `/usage` | How agents are using sgx: calls over time, latency against tokens returned, the per-tool table, what follows what, repeated arguments, errors, sessions and the live trace |
| `/runs` | `sgx build` runs read from `.sgx/harness`, live: `/runs/:id` has the plan board (status, attempts, stages with timings, checks, verdicts), task and commit-diff drawers, each attempt's worker stream, the inbox with an answer form, the log tail, an app preview (phone/desktop, reload, screenshots) and a calls timeline merging telemetry with stream events (`docs/ui-runs.md`) |
| `/context` | Task and budget (200–64,000 estimated tokens), exact agent-facing output, budget usage and dropped candidates |
| `/concepts` | The concept vocabulary, how many symbols carry each, a question box answered from the index, and every assignment with its confidence |
| `/workspace` | Every served repository with counts, branch and published packages, and the cross-repo import links between them |
| `/git` | Working tree, the commit stream with a selected commit's files, and the author table |
| `/github` | Pull requests and issues from the API; `/github/:number` opens one pull request's files, symbols, blast radius, tests, downstream repositories and suggested reviewers |

All pages refetch on SSE epoch events. The sidebar offers Auto/Light/Dark;
mobile navigation becomes a horizontal strip. `/` opens search; `⌘K` focuses
the jump box, and `g` followed by a navigation hint changes screens.
Hotspot bubbles can spread horizontally up to 0.32 commits to separate overlaps;
tooltips and the table retain exact values.

The typed UI client calls local `/api/*` endpoints for `repos`, `workspace`,
`stats`, `overview`, `feed`, `changes`, `search`/`find`, `symbol/:handle`,
`file?path=`, `graph`, `flow`, `modules`, `hotspots`, `context`, `impact`,
`check`, `notes`, `usage`, `usage/trace`, `usage/sessions`, `git`, `git/commits`, `git/commit/:sha`, `git/authors`,
`git/owners`, `concepts`, `concept`, `where`, `github`, `github/pr/:number`, `github/touching`, `runs`, `runs/:id`, `runs/:id/live/:stream`, `runs/:id/calls` and `runs/:id/commit/:sha`; answering a run's question is a `POST` to `runs/:id/inbox`; syncing is a
`POST` to `github/sync`, so no read ever triggers one by accident. SSE uses `/api/events`, which also carries `{type: "run"}` events when a run's files change, so CLI-started runs appear live. Request paths cannot escape the
repository; notes render as text.

Every endpoint takes `?repo=<slug>`, defaulting to the first repository served;
`/api/repos` lists them. The sidebar shows a repository picker when more than one
is served, and every repository's epochs stream on the one SSE connection, so the
screens refetch only for the repository they are showing.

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
tests, git status/log/owners, enrichment and concept lookup from recorded
judgements, GitHub sync/prs from recorded responses and a pull request's blast
radius,
a signature-change guard, post-edit hook JSON, an edit under watch and
its persisted feed, MCP initialize/list/call (including the structured lookup
tool registrations), UI `/api/stats` on an OS-assigned port, a two-repository
workspace with federated `find`/`stats` and the UI serving both, and flavor
regressions. The run uses its own `$SGX_HOME` and sets `SGX_OFFLINE=1`, so it
touches neither your registry nor the network. Children have bounded waits and are stopped before temp repos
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
bun run eval:context --min-recall 0.75
bun run bench --check
```

`.github/workflows/ci.yml` runs all of these on every push except the benchmark
*gate*: the targets are wall-clock on an M-series Mac, and a shared runner measured
the post-edit hook at 416 ms against 140 ms locally. CI records the numbers so a
catastrophic regression is visible in the log; `--check` stays the gate on hardware
we control.

Real run, 2026-09-20; machine, runtime and all measurements below are copied
from `bun run bench --check`:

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

Two of these were over their nominal targets for a long time, and profiling found
one cause rather than many. `workingChanges` — what `check`, `impact --diff`,
`tests --diff` and the post-edit hook all start with — ran four git subprocesses
in series at roughly 13 ms each. HEAD now comes from reading `.git` instead of
spawning `git rev-parse`, and the three remaining commands are independent, so
they run together: 53 ms to 13 ms, and `check --file` from 68 ms to 26 ms. The
post-edit hook went from 243 ms to 140 ms and is now inside its 150 ms target.

The one-file edit is 28 ms against a 25 ms target, down from 43 ms. What is left
is almost entirely one `git ls-files` spawn on the full-refresh path; the watcher,
which passes the changed paths directly, skips it and indexes in about 3 ms.

Token counts are estimates (~4 characters/token). On this synthetic corpus,
outlines save 89.0% of bytes and the replayed ledger saves 58.0%. The 4k context
pack is 3.7% larger than the naive caller-file read: it includes additional
related context, so savings are not guaranteed. Cold indexing also writes the
commit log and per-file line counts now, which this corpus (one commit of 2,000
files) absorbs without leaving its target.

## Landing page

`bun run site` writes the site into `site/`. `site/index.html` is the landing
page: headlines and section prose are landing-page copy and live in
`scripts/site-content.ts`. **Examples never do.** Every terminal block on it is
resolved out of this README by a command that appears inside it:

```ts
terminal("sgx context login --budget 200")
```

An unresolved or ambiguous reference throws, so a command shown on the page is a
command that was really run here, and deleting or editing an example above breaks
the build instead of leaving the page stale. Headline figures work the same way —
the four latency numbers are read out of the benchmark block by regex, not
retyped.

`site/reference.html` is this README in full: every `##` section, in order, with a
sticky contents column. The two pages share one header, footer and stylesheet, and
link to each other.

Beside them the build writes `llms.txt` (the project in Markdown: one `##` per
capability with its captured example), `AGENTS.md` (install, the smallest real
run, the tool table and the three mistakes that waste a context window),
`index.md` and `reference.md` (each page as Markdown), `sitemap.xml`, `robots.txt`
and a committed 1200×630 `og.png`. Both pages carry a canonical URL, Open Graph and
Twitter tags and a `SoftwareSourceCode` JSON-LD block written from the same model.

Neither page has network fonts, a build step to serve it, or any script but that
JSON-LD, which executes nothing. `bun test scripts/site.test.ts` fails if a
reference no longer resolves, if a section's prose stops naming a real option, if
a README section is missing from the reference page, or if any committed file is
out of date with this README. [docs/landing-page.md](docs/landing-page.md) records
the composition.

## Boundaries and spec reconciliation

Not in v0.1: type-accurate LSP/SCIP resolution, external-package nodes,
embeddings, hosted/team servers, or UI authentication. What leaves the machine:
the GitHub sync, remote sources (`sgx source add|sync`), and the semantic layer's
two models — jev for `sgx enrich` and for `where` questions the words cannot
place, the narrator for `sgx narrate` — each config-gated or explicit, all stopped
by `SGX_OFFLINE=1`, all replayed from recorded files in tests. Concept assignments are one model's judgement
with its own confidence, reported as such — not ground truth. Cross-repo links are package-name matches, not resolution: sgx says
which repository imports the package, never which symbol in it resolves where. The UI is local only. Unknown languages remain file nodes;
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
tools; current §8 adds `flavors`, the shipped Jev interface adds two more, and
git/GitHub add `git` and `pr`.
Go same-package cross-file calls resolve at 0.9, extending §3's literal
same-file/same-class rule to Go's package scope. These differences are reported
explicitly; the completion pass preserves the newer capabilities. §11's command
list now also carries `docs`.

Document coverage is a claim, not a measurement: a `covers:` glob is whatever the
document says, a `documents` edge is never inferred from prose, and "behind" is a
commit count, not a judgement that the text is wrong. SQL is extracted by a
dialect-agnostic text scanner, not a grammar, so an exotic dialect degrades to
fewer symbols rather than wrong ones.

Spec section ownership: T1 §1; T2 §2; T3 §3; T4 §§4–5; T5 §6;
T6 §7; T7 §§8–9; T10 §10; T14 §11; T13 the benchmark. T8/T9 supply
visual designs, T11/T12 complete the UI screens, and T15 refines §5 relevance.
T14's acceptance covers the CLI audit and integration/documentation checks.
