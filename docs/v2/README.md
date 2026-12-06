# sgx v2

sgx keeps what a team learns about its code as Markdown notes in the repository, reads what each
agent did from the transcripts its host already writes, and hands both back when they matter: in the
agent's context when it opens a file a note covers, and in the review of a change.

- [analysis.md](analysis.md): what sgx is today, what agents actually do with it, what the
  benchmarks found, and why the redesign moves away from competing with `grep`.
- [design.md](design.md): the redesign. Nouns, note format, sessions, review, `ask`, the agent
  contract, the screens, collaboration through git, what happens to each part of v1, build order and
  how to measure it.
- [graph.md](graph.md): the knowledge graph joining code, notes, documents, concepts, commits,
  people, pull requests, saved reviews and agent sessions.
- [agents.md](agents.md): sgx inside real Claude Code, Codex and opencode sessions, and the memory
  benchmark (plain 0 of 12, v2 12 of 12 on tasks where the answer is in a note, at plain's cost).
- [cut.md](cut.md): v1 removed. `sgx <command>` runs `src/v2/cli.ts`; what stayed of v1 is the
  index, parser and git mining v2 runs on.
- `src/v2/`: the product.

The earlier study in `docs/redesign/` (another agent's, same day) is left as it was.

## Run it

From a checkout, `sgx` below is `bun src/cli.ts`.

```sh
sgx ui                     # the web UI on 127.0.0.1:4827, or the next free port
sgx ask "how does context packing work"
sgx brief src/analysis/verify.ts
sgx graph src/analysis/verify.ts   # everything connected to a file, symbol, commit, person…
sgx review                 # add --pr for Markdown, --base <ref> for another base
sgx review --save --verdict approved --comment "checked the retry path"
sgx sessions
sgx note gotcha "Bun HMR renders a blank UI" --on src/ui/server.ts#startUiServer --body "why"
sgx ask "why does verify-edit say verified" --explain   # Claude writes a cited answer
sgx handoff 01a15179       # a session as Markdown another agent can continue from
sgx digest --days 7        # sessions, commits, notes, open questions, stale notes
sgx gaps                   # busy areas with no decision, rule or gotcha yet
sgx graph src/v2/handoff.ts --mermaid
sgx reanchor               # move notes whose symbol moved or was renamed
sgx import-v1              # v1 notes and map decisions and risks, as v2 notes
```

`sgx ui` indexes the repository if it has never been indexed, keeps the index current with the
v1 watcher, and pushes a refresh to the page when the index, the notes or an agent transcript
changes. Output from this repository:

```text
$ sgx ask "how does context packing work"
Areas
  src/context: `context(task, { budget, seeds, workingSet })` (docs/spec.md §5): seeds from the task, personalized PageRank over the CSR adjacency, then greedy fidelity upgrades by score gain per estimated token until nothing fits.
    entry points: packContext src/context/pack.ts:197, getCsr src/context/csr.ts:40, pageRank src/context/csr.ts:133, findSeeds src/context/seeds.ts:211
Code
  function packContext  src/context/pack.ts:197
    197: export function packContext(graph: Graph, task: string, opts: ContextOptions = {}): ContextResult {
```

```text
$ sgx brief src/analysis/verify.ts
src/analysis/verify.ts  (src/analysis)
  - gotcha: verify-edit reports success when tests and the type-check were skipped (proposed) [.sgx/notes/verify-edit-reports-success-when-tests-and-the-type-check-were.md]
    The verdict is `steps.every((s) => s.status !== "failed")`, so check:ok + types:skipped + tests:skipped prints "verified" (asserted in `verify.test.ts`). A change that no test reaches is a skip, not a failure. Report the three states separately; never read "verified" as "tested".
  owners: TimMikeladze (4)
  callers outside the file: 3 in 3 files: verifyCommand src/analysis/cli.ts:169; completionBlocker src/map/policy.ts:132; TOOLS src/mcp/tools.ts:55
  tests that reach it: src/analysis/verify.test.ts, src/map/policy.test.ts
```

`--explain` hands what `ask` found, numbered, to Claude through the `claude` CLI and lists only the
sources the answer cites. It took 4 seconds here:

```text
$ sgx ask "why does verify-edit say verified when tests were skipped" --explain
Verify-edit says "verified" because its verdict only checks that no step failed: `steps.every((s) => s.status !== "failed")` [1]. A skipped step isn't a failure, so check:ok with types:skipped and tests:skipped still prints "verified" [1]. ...

[1] gotcha verify-edit reports success when tests and the type-check were skipped  .sgx/notes/verify-edit-reports-success-when-tests-and-the-type-check-were.md
[4] file verify.ts  src/analysis/verify.ts:4
[5] file cli.ts  src/analysis/cli.ts:168
```

Ask in the web UI (`#/ask?q=`) has the same thing behind an Explain button.

The web UI is described in [ui.md](ui.md). Screens, from the JSON contract fixture
(test/helpers/json-contract.ts): [the project](previews/project.jpg), [the src/auth area](previews/area.jpg),
[src/auth/login.ts with its notes](previews/code.jpg), [what is connected to it](previews/connections.jpg),
[the review queue in Memory](previews/memory.jpg), [all notes by area](previews/library.jpg),
[an answer in Ask](previews/ask.jpg), [what sgx gives agents](previews/agents.jpg),
[a session](previews/session.jpg), [Review of the uncommitted edit](previews/review.jpg).

## The knowledge graph

`sgx graph` and Explore in the web UI show one node and everything connected to it. In this repository
that joins 177 commits (117 co-authored by Claude, read from their trailers), 5,271 commit hunks that
recall mapped onto symbols, 77 Claude Code and Codex sessions, 19 notes, the documents with `covers:`,
and the import and call graph. A session is matched to the commits it most likely made (14 for one
session on 2026-09-22), marked as inferred.

```text
$ sgx graph src/analysis/verify.ts
file src/analysis/verify.ts
  src/analysis
Area
  src/analysis
What it defines
  verifyEdit  function in verify.ts:64  (3 callers)
  renderVerify  function in verify.ts:130  (3 callers)
  run  function in verify.ts:39  (2 callers)
  typecheckCommand  function in verify.ts:48  (2 callers)
  typeErrorFiles  function in verify.ts:62  (2 callers)
  tail  function in verify.ts:123  (1 caller)
  VERIFY_LOG  const in verify.ts:18  (exported)
  VerifyStep  interface in verify.ts:21  (exported)
  VerifyResult  interface in verify.ts:29  (exported)
Tests that reach it
  src/analysis/verify.test.ts
Files it imports
  src/db/graph.ts
  src/analysis/test-command.ts
  src/analysis/check.ts
  src/analysis/diff.ts
  src/analysis/tests.ts
Files that import it
  src/analysis/verify.test.ts
  src/analysis/cli.ts
  src/mcp/tools.ts
  src/map/policy.ts
  docs/redesign/2026-10-18-project-audit.md
Notes and documents about it
  verify-edit reports success when tests and the type-check were skipped
Commits that changed it
  fix(map): the done-gate runs covering tests itself when no passing run is recorded  ea83651 by TimMikeladze with Claude  (+2 −1, 13d ago)
  docs: point references to the deleted agent-harness plan at the commit that removed it  d3dac79 by TimMikeladze with Claude  (+2 −2, 23d ago)
  refactor: remove the agent harness, sgx loop, sgx build and sgx hunt  14587b2 by TimMikeladze with Claude  (+1 −1, 23d ago)
  feat: verified edits — the pre-edit hook names the callers a signature change breaks, and verify-edit gives one verdict  805037d by TimMikeladze with Claude  (+137 −0, 27d ago)
People who changed it
  TimMikeladze  (100% of commits)
  Claude (agent)  (co-authored 4)
Agent sessions that edited it
  make logout clear only the caller's session  (1 edit, 27d ago)
```

`--mermaid` prints the same neighbourhood as a flowchart for a doc or a PR description; the Graph
screen has "Copy as Mermaid":

```text
$ sgx graph src/v2/handoff.ts --mermaid
flowchart LR
  n0["file: src/v2/handoff.ts"]
  n1["area: src/v2"]
  n0 -->|"Area"| n1
  n2["symbol: renderHandoff"]
  n0 -->|"What it defines"| n2
```

Saved reviews (`sgx review --save`, or Save review on the Review screen) go to `.sgx/reviews/`
and show up in the graph on every file and area they covered. This repository has no pull requests,
so the pull-request nodes are covered by tests rather than its own data; `sgx github sync` fills them
for a repository that has them.

## Wire it into Claude Code, Codex and opencode

`sgx init` merges the hooks and the MCP server into the repository's agent configuration, adding
only what is missing; a second run changes nothing. `--dry-run` prints what it would add. From this
checkout:

```text
$ sgx init --dry-run --claude --codex
.claude/settings.json: would add hooks.SessionStart → bun /path/to/sgx/src/cli.ts v2 hook; hooks.UserPromptSubmit → bun /path/to/sgx/src/cli.ts v2 hook; hooks.PreToolUse (Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch) → bun /path/to/sgx/src/cli.ts v2 hook
.mcp.json: would add mcpServers.sgx-v2 → bun /path/to/sgx/src/cli.ts v2 mcp
.codex/config.toml: would add mcp_servers.sgx-v2; hooks.SessionStart; hooks.PreToolUse (Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch). Codex reads it only once this repository is trusted: open it in Codex once and trust it, or add it under [projects] in ~/.codex/config.toml
```

`--opencode` adds the MCP server to `opencode.json` and a notes index to `AGENTS.md`; on opencode 1
it also writes a plugin that appends a file's notes to read and edit results. The `PreToolUse` hook
also reads the file names inside a Codex `apply_patch`.

This repository is wired for Claude Code: `sgx init --claude` added the three hooks to the tracked
`.claude/settings.json` and created `.mcp.json`. A headless `claude -p` session here that opened
`src/analysis/verify.ts` got the verify-edit gotcha from the hook and quoted it in its answer.

`sgx eject` takes out exactly what `init` added: hook entries that run `v2 hook`, the `sgx-v2`
MCP entries, the opencode instruction and marked plugin, and the marked `AGENTS.md` block. Anything
else in those files stays. `--dry-run` prints what it would remove.

`sgx mcp` is the MCP server. Claude Code gets `find` and `review`, plus `ask` and `note` when the
repository keeps notes; hosts without sgx hooks get all six, `graph` and `brief` too; `"mcpTools"` in
`sgx.json` picks them yourself. Each is always-loaded
with a one-line description, so Claude Code can call it without a `ToolSearch` turn. Codex gets no
`find`; the `PreToolUse` hook adds the same matches to its `rg` calls. A note written through it is attributed to
the connected client. [agents.md](agents.md) has what each agent did with all of this in real runs.

## Draft notes from a session

`sgx distill <session>` (or "Draft notes from this session" on the Session screen) sends a finished
session's prompts, edits, failed-then-passing commands, last message and the existing note titles to
Claude through the `claude` CLI (`--model sonnet` by default) and writes up to three proposed notes.
Anchors outside the files and symbols the session touched are dropped. On session `e9097896` here,
which edited 21 files, a dry run took 6.5 seconds and proposed:

```text
$ sgx distill e9097896 --dry-run
would write gotcha: Payload A/B repo needs a prebuilt translations package before tsc works  [scripts/ab-tasks-payload.ts, scripts/ab-tasks-payload-hard.ts]
  Running tsc on the payload checkout in scripts/ab tasks failed until @payloadcms/translations was built, and pnpm install needed --frozen-lockfile --ignore-scripts plus a manual esbuild rebuild. Without that, type-check and unit-test timings are bogus or errors. Do the setup before measuring arms.
would write question: Should routing send only empty word-match results to the model?  [src/semantic/answer.ts#decideRoute, src/semantic/route.ts]
  In two cases word matching guessed right and jev answered none of these. Routing only empty matches would tie word matching at 38 on the sample. That group has only 15 questions, so the gap is within noise. Whether to change routing needs a larger sample.
```

That run also proposed a decision repeating the existing "Push is the default wiring" note; the prompt
now lists every existing note title, and the next run didn't repeat it. The notes from these trial
runs were not kept.

## Keeping notes current

Under Memory in the web UI, Edit changes a note's title, kind, body and anchors; saving pins the anchors to
the code as it is now. Replace writes a new note with `supersedes:` naming the old one and retires
the old one, which stays readable with a "Replaced by" link. Each note lists the commits that touched
its anchored files after it was written, so "does this still hold" has something to check against.

A rename or a move leaves a symbol anchor pointing at nothing. `sgx reanchor` (or "Find where it
moved" on a note whose anchor is missing) moves it to the one symbol with the same body hash, else to
the one symbol with the same name. Two or more candidates is reported and left for you to fix by
hand. A question on Now has a Decide box; answering it turns the note into an accepted decision.

`sgx import-v1` reads v1's `notes` table and map once: notes become gotchas anchored through their
symbol handle, map decisions become decisions (questions if nothing was chosen) and map risks become
gotchas. A title that already exists is skipped, so a second run imports nothing. This repository's
v1 map has only topics and its `notes` table is empty, so here it imports nothing.

## Handoffs and digests

`sgx handoff <session>` (or "Copy handoff" on the Session screen) writes a session as Markdown for
the next agent or person: what was asked, the files and symbols it changed, the checks it ran, the
notes on those files, where it ended, and the `brief` command to run before continuing. No model is
involved. The Codex session that drafted `docs/redesign/` here:

```text
$ sgx handoff 01a15179
...
## Checks
- passed: `bun run typecheck > /tmp/sgx-redesign-typecheck.log 2>&1`
- passed: `bun test > /tmp/sgx-redesign-tests.log 2>&1`
- Only docs and config edited.
```

`sgx digest --days 7` is the week: agent sessions by agent, commits and how many an agent
co-authored, the busiest areas, notes added, open questions and accepted notes whose code changed.
"This week" on Now shows the same numbers and copies the Markdown. `sgx gaps` lists the areas with
the most commits and agent sessions and no decision, rule or gotcha; Now lists them too. Here the top
one is `scripts`, with 43 commits in 90 days.

Agents in the web UI lists every session sgx found, filtered by agent, working now, edited files, no
passing test after the last code edit, area, and the words of the first prompt.

## Teammates' agents (the relay)

```sh
sgx relay serve --port 4830 --token s3cret      # on one machine the team can reach
sgx relay join http://that-machine:4830 --token s3cret   # in each clone
sgx relay status
sgx relay leave
```

Each clone posts its sessions from the last day: agent, person (`--name`, else git's `user.name`),
branch, the first line of the prompt, files edited and, for working sessions, the symbols changed in
the working tree. No code. Clones meet by the repository's first commit, so the remote URL isn't
sent. The UI and the MCP server sync every 30 seconds and cache what comes back in
`.sgx/v2/relay-cache.json`; hooks read only that cache and never call out. When an agent opens a
file a teammate's agent is editing, the `PreToolUse` hook says whose, on which branch and which
symbols. A summary not refreshed in 10 minutes counts as ended. The server keeps 24 hours in memory,
and in `--data <file>` when given.

`bun scripts/relay-two-clones.ts` checks it with two real clones of the test fixture and a headless
Claude Code session in one of them. In the other clone:

```text
$ sgx relay status
relay http://127.0.0.1:4831
working Sam · claude · main: In src/auth/login.ts, add a one-line comment above the login function saying ses  [src/auth/login.ts]
```

and the `PreToolUse` hook for an agent about to edit the same file adds: "Sam's claude agent is
editing src/auth/login.ts right now on main (…). Avoid changing the same symbols, or tell the person
you are working with."

## The notes in this repository

`.sgx/notes/` holds 19 notes written while analysing sgx: gotchas found in v1 (`verify-edit` counting
skips as success, every diff taken against HEAD, handles changing on rename), rules (`parseFile` never
throws, lookup refuses a changed snapshot, hooks never deny), two decisions, six concept notes for
areas whose header comments describe them badly, and one question for you. All are `proposed`.
Accept, reject or answer them under Memory in the web UI or with `sgx accept|retire|answer`.

The root `.gitignore` now ignores `.sgx/*` instead of `.sgx/` and re-includes `.sgx/notes/` and
`.sgx/reviews/`, so notes and saved reviews can be committed. That also un-hides `.sgx/map.json` and `.sgx/.gitignore`, which v1's own
`.sgx/.gitignore` already re-includes.

## What each goal has, and what checked it

| Goal | What exists | Checked by |
|---|---|---|
| Understand the project | Explore: the project's own summary, the map of areas with their purposes and how they import each other, the map of an area's files, every file's source with its notes, callers and links to definitions, who worked on it; `ask`, `brief`, `graph` | the area map: five blind reads of screenshots of the earlier UI by agents with no context (the last two answered every question correctly, rating it 3 of 5); the source view: tests for what it is built from, and by hand in Chrome on this repository |
| Understand what agents did | sessions read from Claude Code and Codex transcripts, Agents in the web UI, `handoff`, `digest`, review's "who made it" and test-after-edit checks | this repository's 80 sessions; a review that counts a piped test run by its summary |
| Store knowledge | notes in `.sgx/notes`, anchored to symbols with body hashes; concept notes as area purposes; `distill`, `reanchor`, `import-v1` | tests for each; 25 notes on this repository |
| Collaborate | notes and saved reviews are files in git; the relay for teammates' sessions; overlap warnings in hooks and on the project page | relay tests; `scripts/relay-two-clones.ts`: a Claude Code session edits `src/auth/login.ts` in one clone, and the other clone's `relay status` and hook name that agent (run twice on 2026-10-19, about $0.03 each) |
| Make decisions informed | decision and question notes, the review queue in Memory with Accept, Reject and Decide from the keyboard, Decide on the project page, supersede with history, notes in briefs and review packets, "changed since written" | tests; the v1 question here was answered and is now a decision |
| Agent integration | `init` and `eject` for Claude Code, Codex and opencode; three hooks; six MCP tools, two to four offered by default; Agents in the web UI shows which hosts are wired and the text each hook and tool returns | Claude Code: 4 of 4 with sgx against 0 of 4 without after the rename, MCP tools called by name; Codex and opencode runs in [agents.md](agents.md) |

## Checked

- `bun test src/v2`: 35 pass. They cover the note format, anchor freshness through edit, accept and
  delete, the once-per-session hook, prompt matching, Claude Code and Codex transcript parsing,
  command classification, the review packet on HEAD and on a feature branch, test status going from
  not run to passed, the atlas and its layout, `ask`, the CLI refusing an unknown flag, and the graph:
  co-author trailers, a file's and a commit's neighbourhoods, resolving what a person types,
  session-to-commit matching, pull requests from synced GitHub rows, saved reviews, the MCP server
  over an in-memory transport, `init` merging and idempotence, Codex patch paths in the hook, and
  distill's validation with a stand-in model, eject, import from v1, re-anchoring a moved function,
  edit and replace, handoff, digest and gaps, explain with a stand-in model, and Mermaid output.
- `bun test`: 198 pass, 0 fail: the v2 tests plus the engine tests that survived the cut (parse,
  index, git history, the watcher, documents, flavors, GitHub, the landing page). The two that failed
  before the cut tested v1's launcher and transparent mode and went with them.
- `bun run typecheck`: clean.
- In Chrome against this repository, after the UI was rebuilt on 2026-11-13 ([ui.md](ui.md)): the
  project page (the three lenses, hover and focus on an area), an area (the file map, the files
  table), a file and a symbol (notes above the code, caller counts, links to definitions, `?line=`),
  the connections diagram, Memory (a note with its anchored source and the text agents get), Agents
  (the wiring table, the console for `start`, `open`, `graph` and a refused path outside the
  repository, a session with the notes sgx showed it), Review of the working tree, the palette (find
  by name, ask); light and dark; a 390 px wide frame for the project, an area, a file, a commit,
  Memory, Agents and Review with no horizontal scroll, and the file drawer. No console errors.
  Not exercised after the rebuild: the buttons that write (Accept, Decide, Edit, Replace, Save
  review, Draft notes, Explain); their API calls are unchanged.
- After the Memory, Ask and Vercel-style pass on 2026-11-17, in headless Chrome: every section in light
  and dark at 1440 px and at 360 px with no horizontal scroll and no console errors; on a clone of this
  repository, the review queue's `J`, `K`, `A` (accept), `X` (reject) and `E` (edit, with typing in the
  form not triggering shortcuts), the palette opening a symbol and asking a sentence, the project
  page's ask field, and "Write a note" from an empty area in the library. Not exercised: Decide,
  Replace, Save review, Draft notes and Explain.

## Not done yet

- opencode 2 gets the MCP tools and the `AGENTS.md` instruction but no hook, so notes don't reach its
  agent unasked; in one run it called no sgx tool. See [agents.md](agents.md).
- The memory benchmark is two tasks on a fixture at n of 3 to 6 ([agents.md](agents.md)). It shows
  the delivery works at no extra cost; it doesn't show how often notes matter on real work. The next
  step is the A/B harness's larger task sets.
- `ask` is lexical: symbol names, docs and lines where two or more of the question's words meet.
- Sessions come from Claude Code and Codex transcripts. Edits made through shell commands (`sed`,
  heredocs) aren't recorded as edits. A test run piped into `tail` or `grep` is judged by the
  runner's own summary (bun, jest, vitest, pytest) when it prints one, else by the pipe's exit code.
- Review analyses the first 60 changed symbols, shows no reach for deleted symbols, and counts only
  import-bound or same-scope callers (confidence 0.9 and up).
- Sessions and the shown-notes ledger are JSON caches under `.sgx/v2/`, not the `.sgx/local.db` the
  design describes; hooks don't record events yet, so "working" means a transcript changed in the
  last 5 minutes.
- The relay carries teammates' sessions to the hooks and to the Now API (`team`, and overlaps in
  "needs you"), but Now doesn't render a teammates list yet.
