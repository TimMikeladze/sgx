# The guard: sgx's routing rule, enforced

`ROUTING_LINE` ("prefer sgx's tools over grep, find, ls and whole-file reads") reaches an agent as
an *instruction* — MCP server instructions, the SessionStart hook, `AGENTS.md`. Instructions lose to
other instructions: a session whose system prompt says "do your work through Bash" greps anyway,
and a client that defers MCP tools never has them loaded when the first search happens.

So the rule also ships as a guard. A hook is not advice: a denied call does not run, and the agent
reads the reason. One decision (`src/claude/guard.ts`) serves every agent; only the adapter differs:

| agent | how the guard runs | installed by |
| --- | --- | --- |
| Claude Code | `PreToolUse` hook `sgx hook pre-tool` on `Bash\|Grep\|Glob\|Read`, and `sgx hook post-shell` after `Bash` | `sgx init --claude` / `--global` |
| Codex | the same hook (Codex shares the hook JSON), on its shell tool names | `sgx init --codex` / `--global` |
| opencode | `.opencode/plugins/sgx.js`: `tool.execute.before` asks `sgx guard` (naming the bash tool's `workdir` when there is one) and throws on a deny or a nudge — the throw is the only channel the model reliably reads | `sgx init --opencode` / `--global` |
| fx | no hooks and no plugins: the PATH shims, when fx is launched behind them (the line `sgx shims` prints: `SGX_AGENT=1`, `.sgx/bin` first on PATH, `ZDOTDIR` and `BASH_ENV`); the `AGENTS.md` block states the rule and the CLI forms either way | `sgx init --fx` (writes the shims and prints the launch line) / `--global` |
| harness workers | the PATH shims: the harness puts `.sgx/bin` first on its workers' PATH with `SGX_AGENT=1`, and the worker prompt carries the rule and the CLI forms | always |
| any shell-driven agent | the PATH shims, launched the same way | `sgx shims` |
| anything else | `sgx guard` — `{"tool","input","cwd"}` on stdin, a decision as JSON out | — |

### PATH shims

`sgx shims` writes `grep rg cat sed head tail find ls` wrappers into `.sgx/bin`. Each is a few lines
of `sh`: with `SGX_AGENT=1` it asks `sgx shim <verb> -- <argv>` — the same `decide` as every other
agent — and either runs the real binary (the first one on PATH that is not `.sgx/bin`) or prints the
redirect on stderr and exits 2. Without `SGX_AGENT=1` a wrapper is a plain pass-through, so a
person's own shell and scripts are never judged even with `.sgx/bin` on PATH. It is the only guard
that needs nothing from the client.

- **Cost** (measured on an M-series Mac): pass-through adds ~1 ms; a guarded call ~38 ms, which is
  the `sgx` process. The fast path skips that process entirely for a filter reading a pipe that names
  no existing file (`… | grep x`, `… | head -20`), the commonest shell read of all.
- **The agent's own shell**: fx runs each command in `zsh -i`, which sources your `.zshrc`, and a
  PATH rebuilt there pushes `.sgx/bin` off the front (seen live, 2026-09-20). So the launch sets
  `ZDOTDIR` (and `BASH_ENV` for bash) to `.sgx/zsh`, whose startup files source yours with the guard
  off (`SGX_AGENT=0` while they run: a `.zshrc` that greps `~/.npmrc` is setup, not the agent), then
  put `.sgx/bin` back in front.
- **A grep with no path and no `-r`** reads stdin (`grep x < file`), not the repository, and is allowed.
- **Worktrees**: a harness worker edits in a linked worktree with no graph of its own; the guard
  reads the worktree's `.git` file, and judges its paths against the main repository's index.
- **The harness's own processes** (test runs, checks, commits) are spawned with the shims taken out,
  so a test script's own `cat` is never judged as the agent's. A script the *agent* runs is judged
  like the agent: prefix it with `SGX_AGENT=0` where that is wrong.
- **Measured**: each decision is a line in `.sgx/shims.jsonl`; `sgx improve` prints the tally per
  agent. fx under the harness runs with `--no-save`, so this log is its only record.
- A shell that defines `grep` or `find` as a function (Claude Code's own shell snapshot does) bypasses
  PATH; that is why Claude Code gets the hook, not the shims. Every session-start message also
tells a client that defers MCP tools to load sgx's before its first search.

## What it decides

A path outside the repository that belongs to another one registered with `sgx repo add`, and indexed
there, is judged against *that* repository's graph, and the redirect names its absolute path —
`search`, `show` and `outline` answer across the boundary (docs/token-budget.md P7). An unregistered
path stays the shell's.

| call | decision |
| --- | --- |
| `Grep` inside the repository, on indexed code | **deny** → `search` (any text) / `find` (a name) |
| `Bash` with any segment that reads or searches indexed code (`grep rg ag ack find fd ls tree cat head tail nl`, `sed -n`) — even beside `git`, a test run or `python3` on the same line | **deny** → the sgx equivalent for that verb, and "run the rest of the line without it"; a denied `ls`/`find` also carries the listing in its reason |
| `Bash` segment that reads (`cat head tail nl`, `sed -n`) or greps an indexed Markdown document over 200 lines, not reading or feeding a pipe | **deny** → `outline <doc>` then `show @section` (`range=`/`around=` for one part); a grep → `search <text> <doc>` |
| `Grep` on an indexed Markdown document over 200 lines | **deny** → `search <text> <doc>` |
| `find … -exec <cmd>` | judged by `<cmd>`: `grep`, `cat`, `head`, `sed -n` are a search or read of what `find` names (**deny** on code); `rm`, `sed -i` and anything else are work (allowed); `-delete` is work |
| `Glob` on indexed code | nudge → `outline`, and the reason carries the listing itself (paths, line counts, one level unless the pattern walks): a client that blocks on a nudge (opencode's plugin) or attaches it as context (Claude Code) serves the answer in the same turn |
| `Read` of a whole indexed code file or Markdown document over 200 lines (no `offset`/`limit`) | **deny**, and the reason carries the file's outline (handles and line ranges), so the next call is a ranged `Read` or a `show` |
| `Read` with `offset`/`limit` of at most 250 lines | allowed: it is targeted, and it satisfies Claude Code's read-before-edit rule (checked 2026-09-20) |
| `Read` with ranges of one long file adding up to over 400 lines in a session (`SESSION_READ_LINES`; Claude Code and Codex hooks, counted once per call even when project and user hooks both run; an edit to the file starts its count over) | **deny**: the chunks are the whole file in pieces; the reason says how much was read and carries the outline |
| `Read` of a long file with a range over 250 lines, or with no `limit` (`offset` alone reads to the end) | **deny**: it is a whole-file read in two arguments (the eight biggest ranged reads in a day cost ~30k tok); the reason names the 250-line cap and carries the outline |
| `grep`, `rg`, `ls`, `find`, `Grep` or `Glob` over indexed JSON, YAML or TOML (`.github/workflows`, `package.json`) | **deny** (nudge for `Glob`) → `search` / `outline`: sgx outlines config into keys, so it has an answer |
| `cat`, `head`, `Read` of a config file | allowed: short, and often needed verbatim |
| anything else — edits, tests, git, pipes into writes, `node_modules`, `/tmp`, short docs, reads of config | allowed, silent |

Each segment of a shell line is judged on its own. An earlier version redirected a line only when
*every* segment was a read, and replaying twenty sessions through it showed where that went: 290
displaced reads and searches rode through on a `; git log`, `; python3 …` or `&& bun test` chained
after them. Work around a search does not make the search work. What still passes:

- a segment that reads a pipe (`bun test | grep FAIL`, `git ls-files | grep cli`): it filters output, not the repository;
- a segment that writes (`grep x src > out.txt`, `sed -i`);
- a read of a Markdown document that feeds a pipe (`cat README.md | grep -c hook`): the pipe decides what reaches the agent;
- heredoc bodies (`python3 - <<'EOF' … EOF`, `cat > f <<EOF`): their lines are data, not commands;
- `VAR=value` prefixes are skipped to find the real verb, so `SGX_GUARD=off grep …` is still a grep —
  the mode is read from the hook's own environment, not the command line.

"Indexed code" means a path in the graph's `files` table whose language is a programming language.
Markdown is indexed by section, so a long document (over 200 lines — `README.md` is 2,000) is
guarded file by file; a short one, and a directory of them, is left to the shell. JSON, YAML and
TOML are outlined into keys, so a search or listing of them is redirected exactly like code, while a
plain read of one is the shell's. HTML, CSS and unknown files are always left to the shell.

A deny is never a dead end. The reason names the MCP tool, says to load it first if the client
lists it as deferred, and gives the CLI form (`sgx search <text>` via Bash), which the guard always
lets through.

## When an sgx call never runs

A deny tells the agent to run sgx; if that run fails to launch, the agent reads a shell error and,
left alone, greps for the rest of the session (seen 2026-09-21: `SGX="bun cli.ts"; $SGX search x`,
which zsh runs as one file named "bun cli.ts"). Two things close that:

- **One word to type.** Every command sgx hands an agent — redirects, the wide note, the
  `AGENTS.md` block — reads `sgx …` when the `sgx` on PATH is this same sgx (the compiled binary, or
  this checkout's `dist/sgx` from source; `agentCommand` in `src/claude/init.ts`), and the absolute
  form otherwise. Hook and MCP registrations keep the absolute path.
- **`sgx hook post-shell`** (`PostToolUse` and `PostToolUseFailure` on `Bash`): a line that mentions
  sgx and printed a launch error (`no such file or directory`, `command not found`) gets context
  naming the error and the inline form, and saying to retry before grep. Silent for everything else,
  including an sgx call that ran and found nothing. Each one is logged to `.sgx/launch.jsonl`, and
  `sgx improve` reports them as a `launch` finding (docs/improve.md), transcripts from before the hook
  included.

## Escape hatches

- `--mode nudge` (or `SGX_GUARD=nudge`): every deny becomes context attached to the call instead.
- `SGX_GUARD=off` or `SGX_DISABLE`: silent.
- The guard never fails a turn: any error, malformed input or missing graph means "allow".

## Trace

`sgx trace on` makes each sgx call visible in the agent's own UI. While an MCP call runs a client
shows little more than "Calling sgx…"; with tracing on, a `PostToolUse` hook on `mcp__sgx__.*`
answers with a `systemMessage` — shown to the person, not the model — naming the call and what came
back:

```text
sgx outline src/claude → src/claude/ · 7 files · outline ~1.1k tok (full ~16k) · ~1.1k tok
sgx find postTool → 4 lines · ~142 tok
```

Every line is also appended to `.sgx/trace.log`, which is what opencode (no hook messages) and
anyone else can read with `sgx trace tail`. `sgx trace off` stops it; `SGX_TRACE=1` or `=0`
overrides the flag for one session. Off by default: it is for the person watching, not the work.

## Finding what gets past it

`sgx improve` replays every displaced shell call in the agents' transcripts through today's guard.
Calls it would still allow come back as one `unguarded` finding with real examples: the list of
holes to close in `decide`, or the sign that the hook is not installed where the agent ran.
