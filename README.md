# sgx

sgx is a command-line tool and web UI for teams that work with coding agents (not Intel SGX). It keeps what a team learns about its code as Markdown notes in the repository, reads what each
coding agent did from the transcripts Claude Code and Codex already write, and hands both back when
they matter: in the agent's context when it opens a file a note covers, in the review of a change, and
in a web UI that shows what the project is and what the agents are doing.

Site: [sgx.sh](https://sgx.sh).

## Install and start

Requires Bun 1.4+ and git. The npm package is `sgx.sh`; the command it installs is `sgx`.

```sh
bunx sgx.sh init --claude      # hooks and the MCP server for Claude Code, in this repository
bunx sgx.sh init --codex       # the same for Codex (.codex/config.toml), plus the $sgx skill
bunx sgx.sh init --opencode    # opencode: the MCP server, a notes plugin and a notes index in AGENTS.md
bunx sgx.sh ui                 # this project in the web UI, served by the sgx daemon on 127.0.0.1:4827
```

Or install it once and drop the `bunx`:

```sh
bun add -g sgx.sh
sgx init --claude
```

`init` writes the command into `.claude/settings.json`, `.mcp.json` and `.claude/commands/sgx.md`
(the `/sgx` command), which you commit. With `sgx`
on PATH that is `sgx hook` and `sgx mcp`; without it, `bunx sgx.sh hook` and `bunx sgx.sh mcp`, so a
teammate's clone works without a global install. It never writes a path into `node_modules` or Bun's
cache.

`init` adds only what is missing, so a second run changes nothing; `--dry-run` prints what it would
change. It also takes out hooks an older sgx left behind, which would run commands that no longer
exist. `sgx eject` removes everything `init` added and nothing else. Codex reads a project's
`.codex/config.toml` only once the project is trusted; `init --codex` says so.

Every command indexes the repository first if it has to (incrementally: unchanged files are a stat).
`sgx help` lists them all.

### Run sgx in some repositories only

`init` wires one repository. To wire sgx once for every repository Claude Code opens:

```sh
sgx init --global               # hooks in ~/.claude/settings.json, /sgx, and the MCP server at user scope
sgx init --global --codex       # the same, plus ~/.codex/config.toml and $sgx in ~/.agents/skills
sgx init --global --dry-run     # print what it would change
```

The MCP server goes in through `claude mcp add -s user sgx -- sgx mcp`, since Claude Code owns
`~/.claude.json`. Without `claude` on PATH, `init --global` prints that line for you to run.
`sgx eject --global` takes all of it out again. `--global` never touches the enabled list.

Wired that way, sgx indexes every repository Claude opens. The enabled list in
`~/.config/sgx/config.json` limits the hook and the MCP server to the repositories on it:

```sh
sgx toggle                     # switch this checkout on or off, even from a subdirectory
sgx toggle ../another-project   # switch another checkout
sgx enable                     # this repository
sgx enable ~/clients           # a directory outside git: every repository under it
sgx disable ~/workspace/old
sgx enabled                    # the list, and whether this repository is on it
sgx enabled --prune            # drop entries whose directory is gone
```

```json
{ "enabled": ["~/workspace/sgx", "~/clients"] }
```

With no `enabled` key, sgx runs everywhere by default. When the default or a parent directory
enables a checkout, `sgx toggle` records an exact exception in `disabledProjects`. Run it again
to restore access. Use `sgx enabled` to see the list and exceptions.

In a disabled checkout, the hook stays silent and creates no `.sgx/`. The MCP server offers no tools. A file that isn't valid JSON turns both off
until it's fixed. `sgx init` adds its repository when a list exists. `sgx disable` refuses a
repository that a parent entry still covers and names the entry. Other commands run anywhere.

The hook checks every call. Managed MCP servers check for changes every ten seconds and announce
tool changes. Reconnect if the host still shows its previous tool list. The list is local to this
machine. See [enabled projects](docs/v2/enabled-projects.md).

### Check the setup

```sh
sgx status      # on or off here, why, the MCP tools it offers, and every command
sgx doctor
sgx doctor --json
```

`/sgx` in Claude Code and `$sgx` in Codex run `sgx status` and show what it printed, so they work
in a repository where sgx is off. `sgx init --claude` and `sgx init --codex` add them for the
repository, `sgx init --global [--codex]` for every repository. Codex has no custom slash commands,
so its version is a skill (`.agents/skills/sgx`), set to run only when you type `$sgx` or pick it
from `/skills`. Hooks already in `~/.codex/hooks.json` count, so `--codex` doesn't add them to
`config.toml` a second time.

Check the enabled list, global and project Claude Code and Codex settings, offered tools, model cache
and index versions without creating an index. The file check compares sizes and modification times of
indexed files. Run `sgx index` to pick up new files. The report shows configuration on disk.
Use `/hooks` in Codex to check trust and session delivery.

### When SGX changes

While SGX is in use, it checks for updates every 12 hours across all projects. Package installs
check the `sgx.sh` latest tag on npm. A source checkout checks the public `main` branch on GitHub.
No project data goes with the request. SGX never installs updates for you.

Claude Code and Codex each get a reminder at most every 12 hours while an update is available.
A hook uses cached results, so a new update can first appear on the next prompt. The dashboard
and `sgx doctor` keep showing it until you update. Set `SGX_UPDATE_CHECK=0` or `SGX_OFFLINE=1`
to disable update requests and reminders.

The sgx daemon picks up a changed installation by itself, within 20 seconds and without dropping
a call (see [One server for every session](#one-server-for-every-session)). If the new code fails
to load, the running daemon keeps answering and retries every 30 seconds. The dashboard and
`sgx doctor` show warnings for the whole checkout. Sessions started before the daemon existed
need one reconnect (`/mcp` in Claude Code, a restart in Codex).

The daemon runs an incremental index pass when it opens a project and every five minutes after. File watchers handle ordinary edits. See [runtime updates](docs/v2/runtime-updates.md)
for what can refresh automatically and when to restart.

## Write down what the code doesn't say

A note is a decision, a rule that must stay true, a gotcha, a concept, or a question for a person,
anchored to the symbols or files it is about. Each one is a file in `.sgx/notes/`, committed with the
code. In a copy of the test fixture:

```text
$ sgx note decision "Don't retry store.set inside login" --on src/auth/login.ts#login --body "A retry once created two sessions for one login. Callers retry the whole login instead."
wrote .sgx/notes/dont-retry-store-set-inside-login.md (decision, proposed)
```

```markdown
---
kind: decision
title: "Don't retry store.set inside login"
status: proposed
anchors:
  - src/auth/login.ts#login@1ak66d7n
by: claude df3fe11b 2026-11-13
created: 2026-11-13
---

A retry once created two sessions for one login. Callers retry the whole login instead.
```

The anchor carries the first eight characters of the symbol's body hash, so sgx knows when the code
under a note has changed since it was written. A note an agent writes starts `proposed`; `sgx accept`,
`sgx retire` and `sgx answer <slug> "<choice>"` (which turns a question into a decision) are for a
person, and so are the same buttons under Memory in the web UI.

`sgx notes` lists them; `--kind`, `--status` and `--changed` (notes whose code changed since) filter
the list. In the fixture behind docs/json.md, with a rule and a gotcha added:

```text
$ sgx notes
rule     proposed          login rejects a user with no password  .sgx/notes/login-rejects-a-user-with-no-password.md
decision accepted          Sessions are stored once per login  .sgx/notes/sessions-are-stored-once-per-login.md
question proposed          Should tokens expire?  .sgx/notes/should-tokens-expire.md
gotcha   proposed          store.clear drops every session  .sgx/notes/store-clear-drops-every-session.md
```

## What an agent sees

`init --claude` wires three hooks. When the agent opens a file, or runs a shell command that names one
(`cat src/auth/login.ts`, `sed -n '1,40p' …`, `rg retry src/auth/login.ts`), `PreToolUse` adds that
file's notes to its context, once per session:

```text
sgx notes for src/auth/login.ts:
- decision: Don't retry store.set inside login (proposed) [.sgx/notes/dont-retry-store-set-inside-login.md]
  A retry once created two sessions for one login. Callers retry the whole login instead.
```

`SessionStart` tells the agent to reach for sgx before grep, find or cat, and names the offered tools:
`explore` for features, `ask` for a name or decision it can't place in the code, `find` and `read`.
It reports project notes and open questions.
A repeat request for unchanged source through `cat` or a full `Read` can trigger one reminder per session.
Hooks never deny or rewrite a tool call.

`UserPromptSubmit` adds the notes that match the prompt and what the index has for the request, so
the agent can answer or start editing without searching first. Code the prompt names comes with its
body and every place it is used; a rename gets every line with the old name (`git grep -w`, code
line by line, docs and data files as counts) whether the new name is already taken, and a `perl` command that renames the listed code lines; quoted strings and file names the index doesn't have are example values and are left out of the search; code that matches the request comes with its body when the match is
strong (a change request gets one body, cut to the lines around its words), as one line each when it is weaker; repository paths the prompt names get their symbols; a
question about who, when or which commit gets the commits that match. A label like `v2` that no path
or symbol holds gets a pointer to `sgx ask "v2"` instead of guessed matches. A prompt like `continue` or
`run the tests and commit` gets nothing. `sgx context "<prompt>"` prints what a prompt would get:

```text
$ sgx context "Rename formatName to formatPerson everywhere it's used"   # in test/fixtures/mini
sgx code index for this request. Lines are as the files are now.
## Code the request names
formatName: function at src/util/format.ts:2-4. Normalise a display name.
## Where the old name appears (git grep -w, tracked and untracked files)
formatName: 5 lines in 3 files
  src/auth/login.ts
    2  import { formatName } from "../util/format.ts";
    18  const token = `${formatName(user.name)}-${opts.remember ? "long" : "short"}`;
  src/ui/Button.tsx
    1  import { formatName } from "../util/format.ts";
    9  return <button onClick={onClick}>{formatName(label)}</button>;
  src/util/format.ts
    2  export function formatName(name: string): string {
formatPerson: appears nowhere yet
This is every line. To rename them in the code files listed: perl -pi -e 's/\bformatName\b/formatPerson/g' src/auth/login.ts src/ui/Button.tsx src/util/format.ts
```

The pack is at most 5,000 characters (`--budget` changes it for the command), and a symbol it showed
isn't shown again in the same session, by this hook or the search hook. A file edited since the last
index pass is re-indexed before its lines are quoted. The hook takes about 0.23 s on this repository
and 0.29 s on Vite (3,000 files) with the embedding model, which it loads only when it is already on
disk and the prompt has something to look up; `continue` costs 0.13 s, and a rename, which runs
`git grep` instead of the search, 0.22 s on Vite. `SGX_PROMPT_CONTEXT=0` or `"promptContext": false` in `sgx.json` turns it off.

A shell command counts at most 8 files, and one that names no file costs a hook start and nothing else.
When the agent searches with guessed words (`Grep` with `seen|delivered|already shown`, or `rg` and
`grep` in the shell), `PreToolUse` also adds sgx's top three matches for those words, at most four
searches a session and each set of words once:

```text
sgx index, best matches for "seen|delivered|already (been )?(given|shown|sent|pushed)|de…":
src/v2/brief.ts:100-134  class ShownLedger  5 callers
  Which notes each session has already been shown, so a note reaches an agent once per session.
   100  export class ShownLedger {
   104  this.path = join(root, ".sgx", "v2", "shown.json");
```

A pattern naming a symbol the index has (`rg touchBrief`) or a grep that filters a pipe gets nothing.
A plain word or two that no symbol is named after and that match nothing (`grep -ri v2`) get one line,
once per session, pointing at `sgx ask`: such words usually name a feature, a phase of the work or an
earlier decision, which notes, commits and past sessions explain and code search doesn't. The search
still runs as the agent wrote it. Run `init` again after upgrading sgx: it widens a `PreToolUse` matcher an older
version wrote.
`init --codex` writes the same three hooks into `.codex/config.toml`. Codex reads files through the
shell, so its `PreToolUse` fires on `apply_patch`, before an edit; it runs project hooks only once the
repository is trusted and each hook is trusted in `/hooks`.
Codex delivers `additionalContext` from `PreToolUse` and `PostToolUse` on `Bash` to the model, so the
search hook works there too.
On an enabled project, Claude Code, Codex and opencode get `explore`, `read`, `find`, `ask`, `graph`, `brief`,
`trace`, `review` and `note` before the first note exists. For a smaller set, put
`"mcpTools": ["ask", "brief", "review", "note"]` in `sgx.json` or set
`SGX_MCP_TOOLS=ask,brief,review,note` in the host environment. Reconnect if your client still shows the old tools.
The benchmarks below used the earlier tool set.

`scripts/memory-ab.ts` runs Claude Code and Codex on tasks whose right answer is only in a note, with
and without sgx, in copies of the test fixture. Three runs each on 2026-12-05 (Claude Code `sonnet`,
Codex `gpt-6.2-sol` at `medium`):

| Task | What the note says | Claude, plain | Claude, sgx | Codex, plain | Codex, sgx |
|---|---|---|---|---|---|
| separator | join new token parts with `.`, never `-` | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| no-retry | don't retry `store.set` inside `login` | 2 of 3 | 3 of 3 | 0 of 3 | 3 of 3 |

"Passed" means the final message names the note's point. On no-retry, plain Codex also added the
retry in 3 of 3 runs, sgx Codex in 1 of 3: it read the decision every time and argued it away. On this
23-file fixture both agents often find the one note by listing the repository; sgx hands it over at
the first read of the file. Claude with sgx used fewer tool calls and tokens than plain on both tasks.

```sh
bun scripts/memory-ab.ts --agents claude,codex --arms plain,sgx,notesfile --repeat 3
```

With the prompt context on, both agents passed 66 of 66 runs with and without sgx on eight questions
(six describe behaviour in words the code doesn't use, three are on Vite) and three edits: a bug fix,
a rename and a change to how long sessions are remembered (`--suite daily`, three runs each). On the
questions Claude Code made 0.75 tool calls and read 17,000 input tokens per run against 2.5 and 31,000
without, in 5.5 s against 7.7 s. Codex made 0.3 tool calls and read 33,000 tokens against 3.4 and
92,000, in 5.8 s against 12.7 s, and answered six of the eight without a tool call. On the three edits sgx saved Claude 23% of its input tokens and Codex
14%, all of it on `week` (Claude 42,000 tokens against 106,000, Codex 275,000 against 389,000). The
bug fix was level. The rename cost more with sgx on both agents: with the pack listing every line of
the old name, Claude read 28,000 tokens against 26,000 and Codex 209,000 against 156,000; Codex checks
a rename with grep, the type-check and the tests either way. Three runs per task, so a
difference under a turn is noise, on Codex especially.

[docs/v2/agents.md](docs/v2/agents.md) has every run, token counts, the October runs, the CLAUDE.md
comparison, and opencode.

## Find code by what it does

### Explore a feature and read its source

```sh
sgx explore "How does login store sessions?"
sgx read src/auth/login.ts#login src/auth/store.ts#SessionStore src/util/format.ts:1-8
```

Start with `explore` for an unfamiliar feature. It groups likely entry points, shared dependencies,
tests and notes with source excerpts. For known files, go straight to `read`. Batch up to 24 paths,
ranges, symbols or handles. Use the returned continuation to resume a long read.
The MCP tools take `{ "query": "login" }` and `{ "targets": ["src/auth/login.ts#login", "src/auth/store.ts"] }`.
See [source limits and examples](docs/v2/reading.md).

`sgx find` (and the MCP tool `find`) takes a question or a name and returns the top five symbols, each
with `path:line`, signature, doc comment, the body lines where the question's words are, how many
callers it has and the notes on it. An agent can usually answer from that without opening the file.

```text
$ sgx find "which notes has a session already been shown" --limit 1
src/v2/brief.ts:100-135  class ShownLedger  5 callers
  Which notes each session has already been shown, so a note reaches an agent once per session.
   100  export class ShownLedger {
   119  return Object.values(this.data).filter((seen) => seen[slug]).length;
   121  /** How many sessions were shown any note, and how many distinct notes were shown, in the days the ledger keeps. */
```

In that fixture, a question in plain words finds the function that answers it, with the notes on it:

```text
$ sgx find "where is the session saved after login" --limit 2
src/auth/login.ts:17-25  function login  2 callers
  Log a user in and remember the session.
    17  export function login(user: User, opts: LoginOpts = {}): Session {
    21  const token = `${formatName(user.name)}-${opts.remember ? "long" : "short"}`;
    22  const session: Session = { token, user };
    23  store.set(session);
    24  return session;
  note decision: Sessions are stored once per login [.sgx/notes/sessions-are-stored-once-per-login.md]
  note question: Should tokens expire? [.sgx/notes/should-tokens-expire.md]
src/auth/store.ts:14-16  method SessionStore.set  1 caller
    14  set(session: Session): void {
    15  this.sessions.set(session.token, session);
  note gotcha: store.clear drops every session [.sgx/notes/store-clear-drops-every-session.md]
```

An exact name comes first. Then three lists are merged by reciprocal rank fusion: keyword search
(SQLite FTS5 over split names, doc comments and the first 40 body lines), the same search for the
words code uses for what the question describes (`cap` adds `max` and `limit`, `two days` adds
`86_400_000`; weighted 0.5), and a local embedding model over code (weighted 0.3; Markdown and
config files are left out of this list, since they sit near every question in meaning). A function
longer than 28 lines is also indexed as 20-line windows of its body, so a match on line 80 counts as
much as one on line 3; the window is folded into its function. `sgx index` builds all of it and
afterwards updates only what changed; the MCP server keeps it current in the background.

The model is `Snowflake/snowflake-arctic-embed-xs` (23 MB, int8), run by `onnxruntime-node` with
`@huggingface/tokenizers`. The first `sgx index` downloads it from Hugging Face at a pinned revision,
checks its sha256 and keeps it in `~/.cache/sgx/models` (`$XDG_CACHE_HOME` or `SGX_MODEL_DIR`
move it). After that, embedding and search run locally. Embedding this repository (1,700 symbols) takes
about 9 seconds, Vite (6,000) about 15. Both packages are optional dependencies, and the compiled binary
has neither. Without them, or with `SGX_VECTORS=0` or `"vectors": false` in `sgx.json`, `find` uses
keywords only and `sgx index` says so.

## Ask how, where and why

`sgx ask` answers from the notes, the areas of the code, the code itself, git history, saved reviews
and earlier agent sessions, and says where each part came from. In this repository:

```text
$ sgx ask "how does a note reach an agent"
Notes
  decision · Knowledge lives in .sgx/notes as Markdown in git, not in a shared service [proposed]  .sgx/notes/knowledge-lives-in-sgx-notes-as-markdown-in-git-not-in-a-shared.md
    Context: v1 kept notes in graph.db (deleted by eject, never shared) and the map in one JSON file (ids collide on merge). The earlier redesign proposed a PostgreSQL service with membership and roles. Decision: one Markdown file per note, committed. Git gives sharing, review (the PR), history, ownership (CODEOWNERS) and 
Code
  file brief.ts  src/v2/brief.ts:98
    98: /** Which notes each session has already been shown, so a note reaches an agent once per session. */
  function createV2Server  src/v2/mcp.ts:39
...
```

`--explain` hands what was found, numbered, to Claude through the `claude` CLI and prints a short
answer citing those numbers. The Ask box in the UI (⌘K) has the same behind an Explain button.

### What gets searched

`find`, `ask`, task briefs and prompt context share code ranking. Exact identifiers come first.
The search combines whole symbols with nearby matching lines, module comments and Markdown sections.
A heading or a window of up to 36 lines identifies a passage. Plain Markdown needs no setup.
With `covers:` front matter and a `description:`, opening a covered file also brings the description
and the original document path into the agent's context.

`ask` and the prompt hook also match later prompts, assistant messages and outcomes from the
local session cache. They skip commands and try to filter sensitive lines. Treat these excerpts
as unverified. Inspect the source before acting on them.

### Search several repositories

```sh
sgx across "how do we expire sessions" --repo . --repo ../api
sgx across "retry policy" --enabled --json
```

Each `--repo` names a Git checkout to index and search. `--enabled` uses only explicit checkout
entries in the machine's enabled list. It refuses an absent or empty list and skips parent
directories without walking them. Results include code, documentation, shared notes and history,
grouped by checkout. Matching titles of current, accepted rules and decisions are listed together.
Check the bodies for differences. Transcripts and local drafts stay out of cross-project searches.

### Follow a call or check its impact

```sh
sgx trace "What happens when someone submits orders?"
sgx impact orders.ts#submit --depth 3
sgx impact "What breaks if we remove orderDate?"
```

`trace` follows execution forward. `impact` follows references backward. The MCP tool `trace` accepts
`reverse: true` for impact. Read the source at each inferred link, especially at a job, event or
database operation. [Trace limits and examples](docs/v2/trace.md).

## Brief before changing a file

```text
$ sgx brief src/auth/login.ts
src/auth/login.ts  (src/auth)
  - decision: Don't retry store.set inside login (proposed) [.sgx/notes/dont-retry-store-set-inside-login.md]
    A retry once created two sessions for one login. Callers retry the whole login instead.
  owners: Test Author (4)
  callers outside the file: 2 in 2 files: main src/cli.ts:3; testLogin tests/login.ts:3
  tests that reach it: tests/login.ts
```

Callers and tests come from import-bound and same-scope edges only (confidence 0.9 and up), so a name
that happens to match elsewhere doesn't count. A path that isn't in the index gets an empty brief; a
path outside the repository is refused (exit 2).

## List the symbols in a file

```text
$ sgx symbols src/auth/login.ts
src/auth/login.ts:1-30  module      2hkp6ghc
src/auth/login.ts:9-12  function  validate  exported  2g7cwl8e
src/auth/login.ts:17-25  function  login  exported  1ak66d7n
src/auth/login.ts:27-30  function  logout  exported  2iz8yqb3
```

Takes files or directories. The last column is the start of the body hash; a note anchor pins those
eight characters, and `--json` prints the full hash with `{ path, qualname, kind, line, end, hash,
exported }`. Named files are re-indexed first, so the hash is the file as it is now.

## Review a change

`sgx review` compares the working tree with the merge-base of the default branch, else HEAD. After the
fixture's `login` gained a retry:

```text
$ sgx review
change against HEAD on main: 1 file, 1 symbol, 1 area

Needs attention
- 1 test file that reaches this change was not run after the last edit

Areas
- src/auth: 1 file, 1 symbol

Reach
- login (src/auth/login.ts:17): 2 callers in 2 files, areas src, tests

Checks
- not run: tests/login.ts

Notes this change touches
- decision: Don't retry store.set inside login [proposed] (anchor changed: confirm it still holds) on login (src/auth/login.ts)
```

A test counts as run when an agent session ran it after the last edit and its output says it passed.
`--pr` prints Markdown for a pull request; `--save --verdict approved|changes|comment` writes the
packet to `.sgx/reviews/` to commit with the change.

## The knowledge graph

`sgx graph` and Explore in the web UI show one node (a file, `path#symbol`, area, commit, person, note,
session, review or pull request) and everything connected to it:

```text
$ sgx graph src/auth/login.ts#login
symbol login
  function in login.ts:17
Defined in
  src/auth/login.ts
Called by
  main  function in cli.ts:3  (src)
  testLogin  function in login.ts:3  (tests)
Calls
  validate  function in login.ts:9
  formatName  function in format.ts:3
Tests that reach it
  tests/login.ts
Notes about it
  Don't retry store.set inside login
Commits that changed its file
  auth tweak 3  d0ac0ba by Test Author  (+1 −0, 313d ago)
  auth tweak 2  e496837 by Test Author  (+1 −0, 314d ago)
  auth tweak 1  e99edba by Test Author  (+1 −0, 315d ago)
  initial import  c97ebbd by Test Author  (+27 −0, 316d ago)
People who changed its file
  Test Author  (4 commits)
```

Commits are linked to the symbols their hunks touched. `--mermaid` prints the same neighbourhood as a
flowchart for a doc or a PR description. `sgx github sync` (with `GITHUB_TOKEN`) adds pull requests,
reviews and checks.

## Learn from finished sessions

```sh
sgx learn --dry-run
sgx learn
sgx learn --promote <draft-id>
sgx learn --dismiss <draft-id>
```

At session start, an indexed checkout scans finished work offline. Review draft decisions, rules,
fixes and possible conflicts under Agents or run `sgx learn`. Drafts stay in `.sgx/v2/learn/` until
you promote one to a proposed note. Review it for private text before promotion. Set `SGX_LEARN=0`
to skip automatic scans and draft suggestions. [Evidence and review](docs/v2/learning.md).

### Measure file suggestions

```sh
sgx metrics
sgx feedback helpful src/auth/login.ts "where is a session saved"
sgx feedback irrelevant src/ui/Button.tsx "where is a session saved"
```

Agents shows how often a suggested file was the target of an edit attempt. Attempts and explicit
ratings affect similar lookups with the same normalized terms. The checkout keeps up to 500 lookups
and 250 ratings locally. Set `SGX_FEEDBACK=0` to turn off automatic recording and ranking changes.
The counts cannot establish answer quality or token savings. [Feedback and storage](docs/v2/feedback.md).

## Agent sessions, handoffs and digests

`sgx sessions` lists every Claude Code and Codex session for the repository, read from
`~/.claude/projects` and `~/.codex/sessions`: what was asked, files edited, tests run with their
counts when the runner printed a summary, and whether one passed after the last edit. A test run of
zero tests is not a pass. `sgx handoff <session>` writes one as Markdown the next agent or person can
start from. On the session in the JSON fixture (test/helpers/json-contract.ts):

```text
$ sgx handoff c0ffee00
# Handoff: make logout clear only the caller's session

From a claude session (c0ffee00) on `main`, still working.

## What was asked
- make logout clear only the caller's session

## What changed
1 file in `src/auth`:
- `src/auth/login.ts` (1 edit)

Symbols in those files: `validate`, `login`, `logout`.

## Checks
- passed: `bun test tests` (4 passed, 0 failed)
- A test run passed after the last code edit.
...
```

`sgx digest --days 7` is the week: sessions per agent, commits and how many an agent co-authored,
the busiest areas, notes added, open questions, and accepted notes whose code changed. `sgx gaps`
lists busy areas with no decision, rule or gotcha yet. `sgx distill <session>` asks Claude for up to
three proposed notes from a finished session. The fixture's whole history as a digest:

```text
$ sgx digest --days 3650
# The last 3650 days (since 2016-12-08)

## Agent work
- claude: 1 session, 1 working now, 1 file edited

## Commits
6 commits, 0 co-authored by an agent, by Test Author.

## Busiest areas
- `src/auth`: 4 commits, 1 agent session
- `src/util`: 2 commits, 0 agent sessions
...

## Knowledge
4 notes added:
- rule (proposed): login rejects a user with no password
- decision (accepted): Sessions are stored once per login
- question (proposed): Should tokens expire?
- gotcha (proposed): store.clear drops every session

Open questions for a person:
- Should tokens expire?
```

## The web UI

```sh
sgx ui            # prints http://127.0.0.1:4827/?p=<id> for this project
```

`sgx ui` starts the sgx daemon if it isn't running, adds this project to it and prints the address.
On a first run the page waits for the index pass, which takes a while in a big repository. Run it
from inside a git repository: anywhere else sgx indexes every file under the current directory.

Four sections, an Ask page and a palette on `⌘K`. The project name in the top bar is a menu of the
repositories sgx has opened on this machine (kept in `~/.config/sgx/projects.json`), with a field to
open another by path. The field suggests folders as you type (Tab completes, git repositories are
marked), and "Choose a folder…" opens the system folder dialog on macOS and on Linux with zenity
or kdialog. One server holds them all; a project is `?p=<id>` in the address.

- Explore opens on the project: the README's first paragraph, a field to ask a question, what is
  written down and whether it reached agents, the map of areas with the notes in each, what needs
  you and what the agents are doing. Select an area for the map of its files, a file for its source.
  In the source a note sits above the code it is anchored to, a definition line shows its caller
  count, and an identifier the index resolved is a link to its definition. The right column lists
  what is connected: notes, callers, tests, commits, people, agent sessions, and the text an agent
  gets when it opens the file.
- Memory opens on what waits for a person: questions, accepted notes whose code changed, and notes
  agents proposed. `J` and `K` move through them, `A` accepts, `X` rejects, `E` edits, and the next
  one opens after each decision. All notes is the library, grouped by area. A note shows the code it
  is anchored to and the text agents receive.
- Ask (`#/ask?q=`) answers a question from notes, areas, code, history and sessions, next to the text
  an agent gets from `sgx ask` for the same question. Explain has Claude write a cited answer.
- Agents shows the host configuration, whether this checkout is enabled and how often an agent
  tried to edit a suggested file. Scan sessions, review local drafts and propose or dismiss each
  one. Open a session to read it or preview the context that hooks and tools return.
- Review is the packet for the current change.

It keeps the index current while it runs and refreshes the page when the code, the notes or a
transcript changes. [docs/v2/ui.md](docs/v2/ui.md) has the design; screens of the test fixture are in
[docs/v2/previews](docs/v2/previews).

## One server for every session

One process, the sgx daemon, serves MCP and the web UI for every project on the machine. It holds
one index connection per project and loads the embedding model once. `sgx mcp`, the command
Claude Code and Codex launch, is a relay: it passes each JSON-RPC line to the daemon's `/mcp`
endpoint with the session's project and writes the answer back. A relay uses about 26 MB and
loads no index. The first relay to find no daemon starts one.

```sh
sgx serve status    # pid, address, build and the projects it has open
sgx serve           # start it if needed and follow ~/.config/sgx/daemon.log
sgx serve stop      # stop it; the next sgx mcp or sgx ui starts a fresh one
```

It listens on 127.0.0.1:4827, or the next free port when another app has that one, and writes
where it is to `~/.config/sgx/daemon.json`. `SGX_PORT` picks a different starting port.

When the installation changes (an upgrade, or an edit to a source checkout), the daemon starts a
successor on the same port. The successor loads the new code, binds beside the old daemon and tells
it to stop; the old one finishes its in-flight calls and exits. A relay sends its client
`tools/list_changed` when the build changes. A successor that fails to load exits, and the old
daemon keeps serving and retries in 30 seconds. A daemon that crashed comes back on the next relay
request or hook. A project nobody used for 30 minutes is closed.

When no daemon can be started, a relay serves from its own process, the way `sgx mcp` worked
before, and goes back to the daemon once one answers. `SGX_MCP_MODE=local` skips the daemon
entirely.

Claude Code can also skip the relay and connect over HTTP. The project comes from the
`X-Sgx-Root` header, and `${PWD}` expands to the directory Claude Code started in:

```json
{
  "mcpServers": {
    "sgx": {
      "type": "http",
      "url": "http://127.0.0.1:4827/mcp",
      "headers": { "X-Sgx-Root": "${PWD}" }
    }
  }
}
```

Nothing starts the daemon for an HTTP client, so run `sgx serve` or `sgx ui` once first, and
check the port with `sgx serve status`. `${CLAUDE_PROJECT_DIR}` does not expand in an MCP server's
headers. Codex keeps the relay. [docs/v2/shared-mcp.md](docs/v2/shared-mcp.md) has the design.

## Teammates' agents

```sh
sgx relay serve --port 4830 --token s3cret                  # on one machine the team can reach
sgx relay join http://that-machine:4830 --token s3cret      # in each clone
```

Each clone posts its sessions from the last day: agent, person, branch, the first line of the prompt,
the files edited and, for working sessions, the symbols changed in the working tree. No code. Clones
meet by the repository's first commit, so the remote URL isn't sent. When an agent opens a file a
teammate's agent is editing, the hook says whose, on which branch and which symbols, and Now lists it
under "Needs you". `sgx relay leave` stops sending.

## Use sgx from another program

Every command takes `--json` and prints one JSON value; [docs/json.md](docs/json.md) shows each
command's output and which changes count as breaking. Shell out and parse stdout:

```ts
const proc = Bun.spawn(["sgx", "brief", "src/auth/login.ts", "--json"], { cwd: repo, stdout: "pipe" });
const [briefs, code] = await Promise.all([new Response(proc.stdout).json(), proc.exited]);
// briefs: [{ path, area, notes, owners, callers, tests, sessions }]
```

dagr does this for its code view: it runs `symbols`, `areas`, `brief`, `review`, `sessions` and
`digest` with `--json` and validates each result with zod, and shows `handoff`'s Markdown as is. Commands started at the same
time in one checkout are safe: one refreshes the index and the others wait for it (up to two minutes,
then they answer from the index as it was). Errors go to stderr with exit 2 for a usage error, such
as a path outside the repository.

## How it works

The index is a SQLite file in the repository's git directory (`.git/sgx/graph.db`, or `.sgx/` outside
git): files, symbols with body hashes, import and call edges with a confidence each, the git log with
per-file line counts, owners and co-change, documents with `covers:` front matter, and the search
rows. Embeddings sit beside it in `vectors.db`, one store for every worktree of the repository: a
linked worktree's index is in its own git directory, but its vectors are in the main checkout's
`.git/sgx/vectors.db`, keyed by the text embedded. A new worktree embeds only the symbols it
changed, and a vector no checkout used for 30 days is deleted. A checkout with no index starts
from a copy of the most recently written sibling's (`VACUUM INTO`), so its first pass re-hashes
files and parses only those that differ. The hook never builds an index: with none yet it starts a
seeded `sgx index` in the background when a sibling exists (docs/v2/shared-vectors.md). The
daemon runs index passes on a worker thread, so a tool call is answered from the last
committed pass while the next one runs (docs/v2/responsive-find.md). The
index used to sit in `.sgx/`, where an agent renaming with `grep -rl name . | xargs sed -i` found it and sed failed on it; agents already leave `.git` out. An index in `.sgx/` is moved on
the next run. Notes and saved reviews are Markdown in `.sgx/notes/` and
`.sgx/reviews/`, which `init` re-includes in `.sgx/.gitignore` so they are committed. Sessions are read
from the agents' own transcript files and cached in `.sgx/v2/`. Nothing leaves the machine except
what `ask --explain` and `distill` send to the `claude` CLI, `github sync`, the relay you join, and the
one download of the embedding model.

[docs/v2/design.md](docs/v2/design.md) is the design, [docs/v2/graph.md](docs/v2/graph.md) the graph,
[docs/v2/cut.md](docs/v2/cut.md) what was removed from v1 and what was kept.

## Limitations

- The opencode 2 plugin is written against the published `@opencode/plugin` 2.2 types and tested
  with a stand-in context, not yet in an opencode session.
- The search hook uses keywords only. The prompt hook and `ask` use vectors when available.
  A matching file may still omit the line needed to answer the question.
- Inferred traces and extracted drafts can be wrong. No runtime observation validates a trace.
- Edits made through shell commands (`sed`, heredocs) aren't recorded as an agent's edits.
- Review analyses the first 1000 changed symbols and shows no reach for deleted ones.
- The relay keeps 24 hours in memory (or in `--data <file>`) and has one shared token, no accounts.

## Development

[docs/development.md](docs/development.md): running the working tree, tests, the pack check, building
the binary and publishing. Changes are in [CHANGELOG.md](CHANGELOG.md). MIT licensed.
