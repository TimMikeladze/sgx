# The guard: sgx's routing rule, enforced

`ROUTING_LINE` ("prefer sgx's tools over grep, find, ls and whole-file reads") reaches an agent as
an *instruction* — MCP server instructions, the SessionStart hook, `AGENTS.md`. Instructions lose to
other instructions: a session whose system prompt says "do your work through Bash" greps anyway,
and a client that defers MCP tools never has them loaded when the first search happens.

So the rule also ships as a guard. A hook is not advice: a denied call does not run, and the agent
reads the reason. One decision (`src/claude/guard.ts`) serves every agent; only the adapter differs:

| agent | how the guard runs | installed by |
| --- | --- | --- |
| Claude Code | `PreToolUse` hook `sgx hook pre-tool` on `Bash\|Grep\|Glob\|Read` | `sgx init --claude` / `--global` |
| Codex | the same hook (Codex shares the hook JSON), on its shell tool names | `sgx init --codex` / `--global` |
| opencode | `.opencode/plugins/sgx.js`: `tool.execute.before` asks `sgx guard` and throws on a deny | `sgx init --opencode` / `--global` |
| fx | no hooks and no plugins: the `AGENTS.md` block states the rule and the CLI forms | `sgx init --fx` / `--global` |
| harness workers | jev launches them with no MCP servers and no hooks, so the worker's system prompt carries the rule and the CLI forms | always |
| anything else | `sgx guard` — `{"tool","input","cwd"}` on stdin, a decision as JSON out | — |

fx and harness workers get the rule as an instruction, not enforcement; that is a limit of what
those launchers expose, said plainly rather than papered over. Every session-start message also
tells a client that defers MCP tools to load sgx's before its first search.

## What it decides

| call | decision |
| --- | --- |
| `Grep` inside the repository, on indexed code | **deny** → `find` / `where` |
| `Bash` whose every segment is a read or search (`grep rg ag ack find fd ls tree cat head tail`, `sed -n`) and which touches indexed code | **deny** → the sgx equivalent for that verb |
| `Glob` on indexed code | nudge → `outline` |
| `Read` of a whole indexed code file over 200 lines | nudge → `outline` / `show` (never denied: Claude Code requires a Read before an Edit) |
| anything else — edits, tests, git, pipes into writes, `node_modules`, `/tmp`, docs, JSON, config | allowed, silent |

"Indexed code" means a path in the graph's `files` table whose language is a programming language:
Markdown, JSON, YAML, HTML, CSS and unknown files are left to the shell, because sgx does not
outline them into symbols.

A deny is never a dead end. The reason names the MCP tool, says to load it first if the client
lists it as deferred, and gives the CLI form (`sgx find <name>` via Bash), which the guard always
lets through.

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
