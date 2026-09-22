# `sgx eject`

The reverse of `sgx init`: take sgx back out of a repository's (or the home
directory's) agent configuration, and remove the index. Only sgx's own entries
are touched — the same strip helpers `init --reset` uses (`src/claude/reset.ts`)
decide what is sgx's.

## Behaviour

`sgx eject [--claude] [--codex] [--fx] [--opencode] [--global] [--keep-index]`

- No agent flag means all four (matching `init --global`'s default).
- `--global` ejects from `$HOME` instead of the repo: the same paths
  `init --global` writes. Global config files are stripped, never deleted —
  only the opencode plugin file (which carries sgx's mark) is removed.
- Repo-local eject:
  - `.mcp.json` → `stripServer`; `.claude/settings.json` → `stripClaudeHooks`;
    `.codex/config.toml` → `stripCodex`; `AGENTS.md` → `stripAgentsBlock`;
    `opencode.json` → `stripServer(…, "mcp")`.
  - `.opencode/plugins/sgx.js` deleted only when it starts with
    `OPENCODE_PLUGIN_MARK`.
  - Shims (`.sgx/bin`, `.sgx/zsh`) removed, then `.sgx/` itself unless
    `--keep-index`.
  - The `wiring` key comes out of `sgx.json`; the rest of the file (user
    excludes, concepts) stays.
  - A file left with nothing but sgx's entries (empty JSON object, empty TOML
    text, an `AGENTS.md` that held only the block) is deleted, and the
    directories sgx created for it (`.claude`, `.codex`, `.opencode`) are
    pruned when empty.
- Safety mirrors init: `assertWithinRepo` / `assertWithinHome` over every
  destination before the first write or delete.
- Output: one line per file (`<file>: removed N sgx entries` or `removed` /
  `left alone`), plus `removed .sgx/`. `--json` returns the per-file results.

## Pieces

- `src/claude/eject.ts` — `ejectCommand` + `ejectRepo` / `ejectGlobal`.
- `src/cli.ts` — registered after `init`.
- Tests: `src/claude/eject.test.ts` (init-then-eject round trip, foreign
  entries preserved, `--global` with a temp home, `--keep-index`).
- Docs: README CLI reference, `docs/spec.md` §11.
