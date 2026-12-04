# sgx

sgx is a command-line tool and web UI for teams that work with coding agents (not Intel SGX). It keeps what a team learns about its code as Markdown notes in the repository, reads what each
coding agent did from the transcripts Claude Code and Codex already write, and hands both back when
they matter: in the agent's context when it opens a file a note covers, in the review of a change, and
in a web UI that shows what the project is and what the agents are doing.

## Install and start

Requires Bun 1.4+ and git. The npm package is `sgx.sh`; the command it installs is `sgx`.

```sh
bunx sgx.sh init --claude      # hooks and the MCP server for Claude Code, in this repository
bunx sgx.sh init --codex       # the same for Codex (.codex/config.toml)
bunx sgx.sh init --opencode    # opencode: the MCP server, a notes plugin and a notes index in AGENTS.md
bunx sgx.sh ui                 # the web UI on 127.0.0.1:4827, or the next free port
```

Or install it once and drop the `bunx`:

```sh
bun add -g sgx.sh
sgx init --claude
```

`init` writes the command into `.claude/settings.json` and `.mcp.json`, which you commit. With `sgx`
on PATH that is `sgx hook` and `sgx mcp`; without it, `bunx sgx.sh hook` and `bunx sgx.sh mcp`, so a
teammate's clone works without a global install. It never writes a path into `node_modules` or Bun's
cache.

`init` adds only what is missing, so a second run changes nothing; `--dry-run` prints what it would
change. It also takes out hooks an older sgx left behind, which would run commands that no longer
exist. `sgx eject` removes everything `init` added and nothing else. Codex reads a project's
`.codex/config.toml` only once the project is trusted; `init --codex` says so.

Every command indexes the repository first if it has to (incrementally: unchanged files are a stat).
`sgx help` lists them all.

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

## What an agent sees

`init --claude` wires three hooks. When the agent opens a file, or runs a shell command that names one
(`cat src/auth/login.ts`, `sed -n '1,40p' …`, `rg retry src/auth/login.ts`), `PreToolUse` adds that
file's notes to its context, once per session:

```text
sgx notes for src/auth/login.ts:
- decision: Don't retry store.set inside login (proposed) [.sgx/notes/dont-retry-store-set-inside-login.md]
  A retry once created two sessions for one login. Callers retry the whole login instead.
```

`SessionStart` says how many notes the repository keeps and whether a question waits on a person;
`UserPromptSubmit` adds the notes for files the prompt names. Hooks never deny or rewrite a tool call.
A shell command counts at most 8 files, and one that names no file costs a hook start and nothing else.
Run `init` again after upgrading sgx: it widens a `PreToolUse` matcher an older version wrote.
`init --codex` writes the same three hooks into `.codex/config.toml`. Codex reads files through the
shell, so its `PreToolUse` fires on `apply_patch`, before an edit; it runs project hooks only once the
repository is trusted and each hook is trusted in `/hooks`.
Agents that call tools get the same answers from `sgx mcp`: `ask`, `graph`, `brief`, `review` and
`note`.

On two tasks whose right answer was only in a note (Claude Code, `sonnet`, a copy of the test
fixture), the hooks made the difference at the same cost per run:

| Task | What the note says | Without sgx | With the hooks | Cost per run, with |
|---|---|---|---|---|
| separator | join new token parts with `.`, never `-` | 0 of 6 | 6 of 6 | $0.021 (plain $0.020) |
| no-retry | don't retry `store.set` inside `login` | 0 of 6 | 6 of 6 | $0.017 (plain $0.018) |

[docs/v2/agents.md](docs/v2/agents.md) has the runs, the CLAUDE.md comparison, and how Codex and
opencode did.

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
three proposed notes from a finished session.

## The web UI

```sh
sgx ui            # http://127.0.0.1:4827, or the next free port
```

Four sections, an Ask page and a palette on `⌘K`. The project name in the top bar is a menu of the
repositories sgx has opened on this machine (kept in `~/.config/sgx/projects.json`), with a field to
open another by path. One server holds them all; a project is `?p=<id>` in the address.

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
- Agents lists every session and shows one in full. With none selected it shows which hosts are
  wired and runs what an agent would receive from each hook and from `ask`, `brief`, `graph` and
  `review`, as the same text.
- Review is the packet for the current change.

It keeps the index current while it runs and refreshes the page when the code, the notes or a
transcript changes. [docs/v2/ui.md](docs/v2/ui.md) has the design; screens of the test fixture are in
[docs/v2/previews](docs/v2/previews).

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

The index is a SQLite file in `.sgx/` (ignored by git): files, symbols with body hashes, import and
call edges with a confidence each, the git log with per-file line counts, owners and co-change, and
documents with `covers:` front matter. Notes and saved reviews are Markdown in `.sgx/notes/` and
`.sgx/reviews/`, which `init` re-includes in `.sgx/.gitignore` so they are committed. Sessions are read
from the agents' own transcript files and cached in `.sgx/v2/`. Nothing leaves the machine except
what `ask --explain` and `distill` send to the `claude` CLI, `github sync`, and the relay you join.

[docs/v2/design.md](docs/v2/design.md) is the design, [docs/v2/graph.md](docs/v2/graph.md) the graph,
[docs/v2/cut.md](docs/v2/cut.md) what was removed from v1 and what was kept.

## Limitations

- The opencode 2 plugin is written against the published `@opencode/plugin` 2.2 types and tested
  with a stand-in context, not yet in an opencode session.
- `ask` is lexical: symbol names, docs and lines where two or more of the question's words meet.
- Edits made through shell commands (`sed`, heredocs) aren't recorded as an agent's edits.
- Review analyses the first 1000 changed symbols and shows no reach for deleted ones.
- The relay keeps 24 hours in memory (or in `--data <file>`) and has one shared token, no accounts.

## Development

[docs/development.md](docs/development.md): running the working tree, tests, the pack check, building
the binary and publishing. Changes are in [CHANGELOG.md](CHANGELOG.md). MIT licensed.
