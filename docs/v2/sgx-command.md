# `/sgx`, `sgx status` and wiring sgx once for the user

## Why

Wiring sgx for every repository took two manual steps (`sgx hooks` merged by hand, `claude mcp add`)
and gave no slash command. The `sgx@sgx` plugin that used to ship `/mindmap` went away with v1 and
its marketplace was removed on 2026-12-07, so nothing installs a command today. A repository off
the enabled list also gave no sign of why the tools were missing.

## What we're building

- `sgx status`: whether sgx is on in this checkout and why (no list, the entry that covers it, a
  `disabledProjects` exception, off the list, a broken config), the MCP tools it offers here, how
  to switch it, then the command list from `sgx help`. Works in any checkout, on or off.
- `/sgx` in Claude Code: a command file that runs `sgx status` through `!` and shows the output.
  `sgx init --claude` writes `.claude/commands/sgx.md`; `sgx init --global` writes
  `~/.claude/commands/sgx.md`. The file carries a marker line so `init` refreshes only its own and
  `eject` removes only its own.
- `sgx init --global [--codex] [--dry-run]`: user-scope wiring. Claude Code: hooks into
  `~/.claude/settings.json`, `/sgx` into `~/.claude/commands/`, and the MCP server through
  `claude mcp add -s user` (Claude Code owns `~/.claude.json`, so sgx doesn't write it). `--codex`
  adds the MCP server and hooks to `~/.codex/config.toml`. It doesn't touch the enabled list.
  The command is `sgx` when that is on PATH, else what `selfCommand()` returns.
- `sgx eject --global`: the reverse, including `claude mcp remove -s user sgx`.
- `sgx enabled --prune`: drop `enabled` and `disabledProjects` entries whose path no longer exists.
- `sgx doctor` reports whether `/sgx` is installed (project or global).
- `scripts/memory-ab.ts` runs with its own `SGX_CONFIG_DIR`, so eval checkouts stop landing in the
  machine's enabled list (that's where ~100 dead scratchpad entries came from).

## Not doing

- A Codex slash command. Codex has none for users (custom prompts are deprecated in favour of
  skills), and a skill can't inject a command's output, so `$sgx` is a skill that tells Codex to run
  `sgx status` and show it. `agents/openai.yaml` sets `allow_implicit_invocation: false`.
- No plugin or marketplace: `init` already owns the wiring, and one more install path is one more
  thing to drift.

## Checklist

- [x] spec
- [x] `sgx status`
- [x] command file in `init` / `eject`
- [x] `init --global` / `eject --global`
- [x] `enabled --prune`
- [x] doctor line
- [x] eval config isolation
- [x] tests, README, enabled-projects.md, json.md, CHANGELOG
- [x] Codex: `$sgx` skill from `init --codex` and `init --global --codex`, hooks.json counted,
  doctor per host
