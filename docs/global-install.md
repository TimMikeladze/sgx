# Installing sgx once, for every repository

`sgx init --claude|--codex|--fx|--opencode` wires one repository. `sgx init --global` wires the
*agent*, once, so every repository you open is indexed and routed through sgx without
per-repo setup.

## What it writes

| Agent | File | What is merged |
| --- | --- | --- |
| Claude Code | `claude plugin …` | the `sgx` plugin (`sgx@sgx`): every hook and the mod, see below |
| Claude Code | `~/.sgx/plugin.json`, `~/.sgx/plugin-command` | the mode and the sgx the plugin's hooks run |
| Claude Code | `~/.claude.json` | `mcpServers.sgx` (user scope), classic mode only |
| Claude Code | `~/.claude/settings.json` | sgx hooks only when the plugin can't be installed; otherwise old ones are removed |
| Codex | `~/.codex/config.toml` | `[mcp_servers.sgx]` plus the same two hooks |
| fx | `~/.fx/mcp.json`, `~/.fx/AGENTS.md` | the server, and the block that stands in for hooks fx cannot run |
| opencode | `~/.config/opencode/opencode.json`, `~/.config/opencode/AGENTS.md` | the server, and the same shared block — opencode has no command hooks either |

Merging follows the repository-local rules exactly: never overwrite, never reformat,
an existing `sgx` entry is left as it is, and a malformed file aborts with nothing written.
The one exception is `alwaysLoad`: a server-wide `"alwaysLoad": true` that an earlier version wrote
on the JSON `sgx` entries (`~/.claude.json`, `~/.fx/mcp.json`) is removed. It loaded all of sgx's
tools and overrode the server's own per-tool marks, which load `find`, `search`, `outline` and
`show` at session start and defer the rest. An explicit `"alwaysLoad": false` is left alone.
`--reset` is the exception to "never overwrite". It first removes every sgx entry in these files:
hooks and servers that run sgx, the AGENTS.md block, and Codex's `[mcp_servers.sgx]` and sgx hook
tables. Then it writes them fresh. Use it after an upgrade, a moved checkout, or a switch of Claude
Code's mode. Entries that are not sgx's are left as they are.
`--global` and the repo-local flags are independent; `sgx init --global` with no agent flag
wires all four.

## The sgx plugin

Claude Code gets one plugin, `sgx`, holding the hooks and the mod (the Claude Code half of the map,
[companion.md](companion.md)); how its static hooks pick a mode per call is in [plugin.md](plugin.md).
Claude Code only loads plugins from a marketplace or `--plugin-dir`. The checkout is its own marketplace
(`.claude-plugin/marketplace.json`, plugin source `./mod`), so `--global` runs

```sh
claude plugin marketplace add <checkout>
claude plugin install sgx@sgx --scope user
```

which records `extraKnownMarketplaces.sgx` and `enabledPlugins["sgx@sgx"]` in
`~/.claude/settings.json`. A directory marketplace loads the plugin in place, not from a cached
copy: edits to `mod/` reach the next session or `/reload-plugins`. Both commands are idempotent.
No `claude` on PATH, or a compiled binary outside a checkout, falls back to writing the hooks into
`~/.claude/settings.json` as before. `sgx eject --global` uninstalls the plugin and its marketplace.

## `--git-only`

A global hook fires in every directory an agent is started in, including `$HOME` and
throwaway scratch dirs. Indexing those is wrong, so the hooks installed globally carry
`--git-only`: the hook exits silently, printing nothing, unless the directory resolves to a
git repository or already has a `.sgx/`. Repo-local wiring does not need the flag and does
not get it.

## Opting one repository out

`SGX_DISABLE=1` in the environment, or delete `.sgx/` and keep the directory out of git.
A repository with `.sgx/` is always served, git or not.

## Binary

The hooks and the MCP server record an absolute path to the sgx that installed them
(`dist/sgx`, or `bun <checkout>/src/cli.ts` when run from source). Rebuild in place and
every agent picks it up; move the checkout and re-run `sgx init --global`. What an agent is told to
type is plain `sgx` whenever the `sgx` on PATH is this same sgx (docs/guard.md, "When an sgx call
never runs"); put `dist/sgx` on PATH (`ln -s $PWD/dist/sgx ~/.bun/bin/sgx`) to get it.
