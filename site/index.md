# sgx

sgx gives Claude Code and Codex your project's memory: the decisions, rules and gotchas your team writes down, and a [tree-sitter](https://tree-sitter.github.io/tree-sitter/) index of the code. The agent gets the part it needs when it reads your prompt or opens a file. A web UI shows you what each agent did and what waits on you.

## How sgx works

Your agent gets what the team knows about the code while it works, and nobody has to remember to ask for it. Run `bunx sgx.sh init --claude` once and sgx works inside the agent's ordinary tool calls.

- **You and your agents**: Write down a decision, rule, gotcha, concept or question; Work in Claude Code or Codex as usual
  - along the arrow: notes in git, transcripts on disk
- **sgx**: Keeps notes in `.sgx/notes/`; Indexes the code and its git history; Reads what each agent session did
  - along the arrow: hooks add context
- **The agent**: Gets the code a prompt asks about; Gets a file's notes when it opens the file; Gets the best matches when it greps
  - along the arrow: a change to review
- **You**: See what the change reaches and which tests ran; Accept or reject the notes agents proposed
- Accepted notes reach the next agent that opens that code.

## Fewer searches, fewer tokens

We ran Claude Code and Codex on the same tasks with and without sgx, in copies of the test fixture and on Vite. With sgx, the answer was usually in the agent's context before it made a tool call.

- 0.75 tool calls per question for Claude Code (without sgx: 2.5)
- 33,000 input tokens per question for Codex (without sgx: 92,000)
- 5.5 s to answer a question, Claude Code (without sgx: 7.7 s)
- 3 of 3 Codex runs that found a decision written only in a note (without sgx: 0 of 3)

Three runs per task on 2026-12-05, Claude Code `sonnet` and Codex `gpt-6.2-sol`. A rename cost more with sgx on both agents, because the prompt carries every line with the old name. Every run is in [What an agent sees](reference.html#what-an-agent-sees).

## Memory your team writes down

When you or an agent learn why the code is the way it is, write it down with one command. The note is a Markdown file committed next to the code, and the next agent that opens that code reads it.

- **Decision**: Why the code is the way it is. *Don't retry store.set inside login: a retry once created two sessions.*
- **Rule**: Something that must stay true. *login rejects a user with no password.*
- **Gotcha**: A trap the code doesn't warn you about. *store.clear drops every session, not one.*
- **Concept**: What a part of the code is for. *src/auth: login, logout and the session store.*
- **Question**: Something only a person can decide. *Should tokens expire?* Answering it turns it into a decision.

```text
$ sgx note decision "Don't retry store.set inside login" --on src/auth/login.ts#login --body "A retry once created two sessions for one login. Callers retry the whole login instead."
wrote .sgx/notes/dont-retry-store-set-inside-login.md (decision, proposed)
```

## Agents propose, people decide

A note an agent writes waits for a person. Memory in `sgx ui` is a review queue: accept, reject or edit each note, and answer the questions agents asked instead of guessing.

- **Answers become decisions**: `sgx answer <slug> "<choice>"`, or the Decide box, turns a question into an accepted decision the next agent reads.
- **Notes notice when their code changes**: Each note pins the body hash of the code it is about. When that code changes, briefs and reviews say the note needs a second look, and `sgx reanchor` follows a renamed function.
- **Reviewed like code**: Notes are files, so they go through the same pull request as the change they explain, and `git log` is their history.
- **Gaps are listed**: `sgx gaps` names busy parts of the code with no decision, rule or gotcha yet.

## Answers before the agent searches

When you ask the agent for something, sgx looks it up in the index first and adds the code that answers it to the prompt. The agent can start the work instead of hunting for the code.

- **Named code comes with its uses**: Ask to rename `formatName` and the agent gets the function and every line that uses it, and learns that `formatPerson` isn't taken.
- **Described code is found too**: Describe what the code does instead of naming it, and the code that matches comes along, even when it uses none of your words.
- **Quiet when there is nothing to find**: `continue` or `run the tests and commit` adds nothing. The added text is capped at 5,000 characters, and `SGX_PROMPT_CONTEXT=0` turns it off.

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

## Search by what code does

Ask in your own words and sgx finds the function, even when it uses none of them. `sgx find` gives you the top five, and when an agent greps with guessed words the hook adds the best matches to its search.

- **Your question**: "where is the session saved after login"
  - along the arrow: searched four ways
- **Four kinds of match**: An exact function or class name; Keywords in names, doc comments and code; The words code uses: `two days` also looks for `86_400_000`; Meaning, from a 23 MB model on your machine
  - along the arrow: merged by rank
- **The top five**: File and line, signature and the lines that matched; How many callers, and the notes on it
- **Local**: The embedding model (`snowflake-arctic-embed-xs`) downloads once and is checked by sha256. After that, search never touches the network.
- **Works without it**: Without the model `find` uses keywords. On a fresh set of 20 requests the prompt context carried the answer 16 times either way.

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

## A map of your code

sgx links every function to the code that calls it, the tests that reach it, the notes on it and the commits and people that changed it. `sgx graph` prints it, and Explore in the web UI draws it.

login, function in login.ts:17:
- Called by: main, testLogin
- Calls: validate, formatName
- Tests that reach it: tests/login.ts
- Notes about it: Don't retry store.set inside login
- Commits that changed its file: auth tweak 3, initial import
- People who changed its file: Test Author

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

## Indexed on your machine

sgx reads your code with tree-sitter into functions, classes and the calls and imports between them, and keeps the index in a SQLite file inside `.git/`. After the first run it only re-reads files that changed.

TypeScript, TSX, JavaScript, Python, Go, Rust, C#, Java, PHP, Ruby, Lua, SQL, Racket, JSON, YAML, Markdown, HTML/HTMX, CSS, GraphQL

Embedding this repository (1,700 symbols) takes about 9 seconds and Vite (6,000) about 15. Every command refreshes the index first if it has to; the web UI and the MCP server keep it current in the background.
- **Body hashes**: Every symbol gets a hash of its body. Notes pin it, so sgx can tell when the code under a note changed.
- **Callers you can trust**: Calls are resolved through imports and scope, each with a confidence. Briefs and reviews count only the confident ones.

```text
$ sgx symbols src/auth/login.ts
src/auth/login.ts:1-30  module      2hkp6ghc
src/auth/login.ts:9-12  function  validate  exported  2g7cwl8e
src/auth/login.ts:17-25  function  login  exported  1ak66d7n
src/auth/login.ts:27-30  function  logout  exported  2iz8yqb3
```

## Ask how, where and why

The same answers reach you at the terminal or in the browser and reach the agent through the shell or MCP. Each answer says where it came from.

- **How and where**: From notes, code, git history, reviews and earlier agent sessions. `--explain` has Claude write a short answer that cites them.
- **Before changing a file**: The notes, the owners, the callers outside the file and the tests that reach it.
- **Everything written down**: Every note with its kind and status. `--changed` lists the ones whose code moved since.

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

## Review against what the team knows

Know what a change reaches, whether its tests ran and which decisions it touches before it merges. `sgx review` checks the change against the index and the notes, and `--pr` prints it for a pull request.

- **Reach is callers you can trust**: Only calls resolved through imports and scope count, so the list is short and every line is real.
- **A test ran when its output says it passed**: sgx reads the agent's transcript: the run has to come after the last edit, and a run of zero tests is not a pass.
- **A note whose code changed asks to be confirmed**: The decision on `login` is flagged because `login` changed under it.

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

## What each agent did

sgx reads the transcripts Claude Code and Codex already write, so you can see what each agent was asked, what it changed and whether its tests passed. Nothing has to be logged for it.

- **Hand work on**: `sgx handoff <session>` writes a session as Markdown the next agent or person can start from.
- **The week**: `sgx digest --days 7`: sessions per agent, the busiest areas, notes added and the questions waiting on a person.
- **Teammates' agents**: `sgx relay join` shares session summaries between clones, never code. An agent about to edit a file a teammate's agent is editing is told whose.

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

## The whole project on one page

`sgx ui` opens a local web app on your project. The first screen says what the code is, what is written down about it, what waits on you and what the agents are doing now.

- **Explore**: A map of the code's areas and how they import each other, then any file with its notes, callers and history.
- **Memory**: The review queue for notes and the library of everything written down.
- **Agents**: Every session, and what each hook would hand an agent right now.
- **Review**: The current change, ready to copy into a pull request.
- **Several projects**: One server holds every repository you open; switch from the top bar.

## Before you wire anything



### Does anything leave my machine?

Only when you ask: `ask --explain` and `distill` send what sgx found to the `claude` CLI, `sgx github sync` reads GitHub, a relay you joined gets session summaries, and the embedding model downloads once.

### What does it write into my repository?

`.sgx/notes/` and `.sgx/reviews/`, committed; caches in `.sgx/` that `.sgx/.gitignore` keeps out of git; the hook and MCP entries in `.claude/settings.json`, `.mcp.json` and `.codex/config.toml`, or `opencode.json` and an `AGENTS.md` block for opencode. The index lives in `.git/sgx/graph.db`. `sgx eject` removes the entries and nothing else.

### Why not put the notes in CLAUDE.md?

Every note then rides on every turn: with 20 notes it cost about 1.9 times as much per run in the October benchmark. The hook sends only the notes for files the agent opens.

### Which agents does it work with?

Claude Code and Codex get the hooks and the MCP server (Codex once the project is trusted). opencode gets the MCP server and a notes plugin.

### What doesn't work yet?

Edits made through `sed` or heredocs aren't recorded as an agent's edits, `ask` matches words rather than meaning, and the opencode plugin hasn't run in a live opencode session. The rest is under [Limitations](reference.html#limitations).


## Install and start

Run `bunx sgx.sh init --claude` in a repository; it needs Bun 1.4+ and git. Every command indexes first, and the first `sgx index` downloads the 23 MB embedding model.

- **Pick your agent**: `sgx init` takes `--claude`, `--codex` or `--opencode`, alone or together.
- **Take it back out**: `sgx eject` removes the hooks, MCP entries and the AGENTS.md block. Notes stay.

```sh
bunx sgx.sh init --claude      # hooks and the MCP server for Claude Code, in this repository
bunx sgx.sh init --codex       # the same for Codex (.codex/config.toml), plus the $sgx skill
bunx sgx.sh init --opencode    # opencode: the MCP server, a notes plugin and a notes index in AGENTS.md
bunx sgx.sh ui                 # this project in the web UI, served by the sgx daemon on 127.0.0.1:4827
```

## Links

- Reference (the full README): https://sgx.sh/reference
- Repository: https://github.com/TimMikeladze/sgx
- Agent guide: https://sgx.sh/AGENTS.md
