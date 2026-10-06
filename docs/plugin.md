# One Claude Code plugin

`sgx init --global` used to give Claude Code three things to load: the MCP server in `~/.claude.json`,
command hooks in `~/.claude/settings.json`, and the mod in `mod/` as a separate plugin. Now the
plugin `sgx@sgx` (`mod/`, served by the checkout's own `.claude-plugin/marketplace.json`) carries
the hooks and the mod together, so Claude Code has one thing installed: `sgx`.

## Pieces

- **`mod/hooks/hooks.json`** holds the function-hook module (`modules`) *and* every command hook sgx
  can want (the `HOOKS` list in `src/claude/init.ts`, superset of all modes), each running
  `${CLAUDE_PLUGIN_ROOT}/bin/sgx hook <sub> --plugin`. A test keeps the file and `HOOKS` in step.
- **`mod/bin/sgx`** finds the sgx to run: the command `init --global` recorded in
  `$SGX_HOME/plugin-command` (default `~/.sgx`), else the checkout's `dist/sgx`, else
  `bun <checkout>/src/cli.ts`.
- **`$SGX_HOME/plugin.json`** — `{ "wiring": mode, "syncSources": bool }`, written by `init --global`.
  Plugin hooks are static, so the mode is decided per call instead of per file.
- **`sgx hook <sub> --plugin`** (`pluginHook` in `src/claude/hook.ts`):
  1. silent if the repository wires sgx itself (`.claude/settings.json` or `settings.local.json`
     runs `hook <sub>`): repo wiring wins, no twins;
  2. mode = the repo's `.sgx` config `wiring`, else `plugin.json`, else `push`;
  3. drops the hooks that mode would not install (guard in push, trace outside classic, source sync
     unless `syncSources`) and adds the flags `mergeSettings` would (`--auto`/`--transparent`,
     always `--git-only`).
- **`initGlobal` (Claude)**: installs the plugin first. On success it writes `plugin.json` and
  `plugin-command`, and takes sgx's hooks *out* of `~/.claude/settings.json` (the plugin has them).
  When the plugin can't be installed (no `claude` on PATH, not a checkout) it falls back to the old
  settings hooks. The MCP server stays in `~/.claude.json`, classic mode only, as before.

## Not changed

Codex, fx and opencode can't load Claude Code plugins; their files are written as before.
Repo-local `sgx init --claude` still writes `.claude/settings.json`; the plugin defers to it.
