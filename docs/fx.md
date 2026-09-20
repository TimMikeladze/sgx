# fx wiring

`sgx init --fx` wires sgx into [fx](https://fx.sh), Vercel Labs' native coding agent
(Zig, `curl -fsSL https://fx.sh/setup.sh | bash`, source at `vercel-labs/fx`).

## What fx actually reads

Verified against the fx docs and `vercel-labs/fx` source, not assumed from the
Claude Code shape:

| Surface | fx | sgx uses it |
| --- | --- | --- |
| Workspace MCP | `<workspace>/.mcp.json`, root key `mcpServers` (`src/core/mcp/project_config.zig:464`) | yes — the same file `--claude` writes |
| Private MCP | `~/.fx/mcp.json`, root key `mcp` (alias `mcpServers`) | no — outside the repo |
| Project config | `<workspace>/.fx.json` — five fields, none of them ours | no |
| Instructions | `AGENTS.md` at the workspace root (and `~/.fx/AGENTS.md`) | yes |
| Skills | `skills/`, `.agents/skills/`, `.claude/skills/`, … | no |
| Hooks | in-process handlers registered through libfx (`PreToolUse`, `Stop`, `PostTurnEnd`, `AttentionRequired`) — **not** shell commands from a config file | not possible |

Two consequences drive the design.

**There is no hook to install.** fx's lifecycle hooks are Zig/SDK callbacks an
embedder registers; nothing in `.fx.json`, `~/.fx/settings.json` or `.mcp.json`
runs a command on session start or after an edit. So the orientation Claude Code
and Codex get from `sgx hook session-start`, and the guard they get from
`sgx hook post-edit`, become instructions in `AGENTS.md` telling the agent to run
`sgx map` and `sgx check --file <path>` itself. That is weaker — it depends on the
model following the line — and the doc says so rather than pretending otherwise.

**Workspace MCP servers start pending.** `parseWorkspaceJsonInternal` marks every
`.mcp.json` entry `force_optional`, and `resolveAdmission` returns `pending` for a
name that is neither approved nor rejected; `startup_admission.decide` turns
`pending` into `disabled`. So the server does not connect until it is trusted
once — `fx mcp trust`, `/mcp` inside fx, or `enabledMcpjsonServers` /
`enableAllProjectMcpServers` in `~/.fx/settings.json`. sgx never writes to the
home directory, so `init --fx` prints that as a note instead.

**Version floor: fx 0.0.7.** Project `.mcp.json` and `fx mcp` arrived in 0.0.7
(changelog: "Workspaces can now define project MCP servers in `.mcp.json`");
0.0.6 and earlier read only `~/.fx/mcp.json`, and there the `AGENTS.md` block
still works while the server has to be added by hand with `fx mcp add`.

## What it writes

Repo-local, merge-only, idempotent — the same contract as `--claude` and `--codex`.

1. `.mcp.json` — `mcpServers.sgx` via the existing `mergeMcp`, byte-identical to
   what `--claude` produces. `type: "stdio"` with a string `command` and an `args`
   array is accepted by both (fx: `parseServerEntry`, `"stdio"` and `"local"` are
   the same transport). Running `--claude --fx` together adds the entry once.
2. `AGENTS.md` — an sgx block between `<!-- sgx:start -->` and `<!-- sgx:end -->`,
   appended to whatever is already there. The block is the MCP routing line plus
   the two shell calls that stand in for the missing hooks. Detection is textual
   and marker-based: a file that already carries the start marker is left alone,
   so a hand-edited block survives.

`AGENTS.md` is also read by Codex and several other agents. The block names no
agent's setup beyond the hook-less pair it addresses, and asks for nothing
agent-specific, so sharing the file is a feature — `sgx init --opencode` appends
the same block (docs/opencode.md), and running both installers adds it once.

## Why not a skill

fx discovers `skills/` and `.agents/skills/` and loads a `SKILL.md` only when
invoked. sgx's per-tool detail already arrives that way — the MCP server sends it
as `initialize.instructions`, which fx budgets under
`mcp_server_instructions_bytes` and puts in front of the model once connected. A
skill would be a third copy of the same text, so the `AGENTS.md` block stays at
the routing line and defers the rest to the server.

## Output

```text
$ sgx init --fx
initialised .sgx/ in /tmp/sgx-mini-0kPqa2 · indexed 23 of 23 files (+23 ~0 -0) · …
.mcp.json: added mcpServers.sgx → /path/to/dist/sgx mcp
AGENTS.md: added the sgx block (repo map and check, which fx and opencode have no hook for)
note: fx (0.0.7+) leaves workspace .mcp.json servers untrusted — approve sgx once with `fx mcp trust`, or /mcp inside fx
```
