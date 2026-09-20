# opencode wiring

`sgx init --opencode` wires sgx into [opencode](https://opencode.ai) (`anomalyco/opencode`),
the terminal coding agent. This doc is the design record, in the shape of `docs/fx.md`.

## What opencode actually reads

Verified against the opencode docs (`opencode.ai/docs/config`, `/docs/mcp-servers`,
`/docs/rules`, `/docs/plugins`) and the published config schema
(`opencode.ai/config.json`), not assumed from the Claude Code shape:

| Surface | opencode | sgx uses it |
| --- | --- | --- |
| Project MCP | `opencode.json` / `opencode.jsonc` at the repo root, root key `mcp`, entries `{ type: "local", command: [...], enabled: true }` | yes — `opencode.json` |
| Global MCP | `~/.config/opencode/opencode.json`, same shape | yes, under `--global` |
| Instructions | `AGENTS.md` at the repo root (opencode's canonical rules file, read natively) and `~/.config/opencode/AGENTS.md` globally | yes — the same block `--fx` writes |
| Config instructions | `instructions`: paths/globs/URLs appended to AGENTS.md | no — AGENTS.md is read without it |
| Hooks | in-process plugin handlers in `.opencode/plugins/*.ts` (events `session.created`, `file.edited`, `tool.execute.after`, …) — **not** shell commands named in a config file | not possible |

Two consequences drive the design.

**There is no hook to install.** opencode's lifecycle hooks are TypeScript/JavaScript
plugin functions, and the config schema has no place that names a command to run on
`session.created` or `file.edited`. A plugin *could* spawn `sgx hook post-edit`, but a
plugin has no documented way to put the hook's `additionalContext` in front of the
model — the output would land in the log. So, exactly as with fx, the orientation and
the edit-time guard become instructions: the marked `AGENTS.md` block, which opencode
reads natively, asking the agent to run `sgx map` and `sgx check --file <path>` itself.
Weaker than a hook, and said plainly. `--fx` and `--opencode` therefore share one
block, and the block's wording names both agents.

**No approval gate.** Unlike fx, a `type: "local"` server in project `opencode.json`
connects without a trust step, so `init --opencode` prints no note. The server's
`initialize.instructions` reach the model once it starts.

`timeout` on a local server defaults to 5 s; the entry sgx writes carries 30 s, the
same allowance the Codex installer gives (`startup_timeout_sec = 30`).

JSON, not JSONC: sgx writes and merges `opencode.json` with the strict parser every
other JSON destination uses. A commented `opencode.jsonc` is never read or touched.

## What it writes

Repo-local, merge-only, idempotent — the same contract as `--claude`, `--codex` and
`--fx`:

1. `opencode.json` — `mcp.sgx` added unless an `sgx` entry is already there, whatever
   it says; an existing `mcp` that is not an object aborts with nothing written.
2. `AGENTS.md` — the shared sgx block between `<!-- sgx:start -->` and
   `<!-- sgx:end -->`, appended to whatever is already there. Detection is textual:
   a file that already carries the marker, or already tells the agent about
   `sgx map`/`sgx check`, is left alone.

`--global` adds `~/.config/opencode/opencode.json` and `~/.config/opencode/AGENTS.md`;
no `--git-only` is needed because no hook is installed.

## Telemetry

`OPENCODE` and `OPENCODE_PID` name the agent to `detectAgent` (`SGX_CLIENT` still
overrides). `OPENCODE_CONFIG_DIR` is deliberately not a signal: wrappers that embed
opencode set it for their own purposes.

## Out of scope

- An opencode adapter in jev's provider spine (`--provider opencode`) — separate
  feature, not agent wiring.
- opencode transcript mining in `sgx improve` (claude/codex today).
- A `.opencode/plugins/sgx.ts` that shells out to the hooks — rejected above.

## Output

```text
$ sgx init --opencode
initialised .sgx/ in /tmp/sgx-mini-… · indexed 23 of 23 files (+23 ~0 -0) · …
opencode.json: added mcp.sgx → /path/to/dist/sgx mcp
AGENTS.md: added the sgx block (repo map and check, which fx and opencode have no hook for)
```
