# Cutting v1

sgx with v1's surface removed: `sgx <command>` is what `sgx v2 <command>` was, and the v1 commands,
MCP tools, UI routes, map, guard and Claude Code mod are gone. The goal for the redesign said "ZERO
BACKWARDS COMPATIBILITY IS NEEDED", which answered the question in
`.sgx/notes/ship-v2-beside-v1-for-one-release-or-delete-the-v1-commands.md`. v1 is in git at
`997ca56`, the last commit with both.

## What stays

The engine v2 runs on, decided by following v2's imports rather than by name:

| Kept | Why |
|---|---|
| `src/parse`, `src/index`, `src/flavors`, `src/db` | the symbol index and its database |
| `src/git` | history mining for commits, owners and co-change |
| `src/watch/watcher.ts`, `feed.ts` | keeps the index current while the UI or MCP server runs |
| `src/analysis` files v2 imports (diff, impact, documents) and what they import | review reach and doc covers |
| the `src/render` files the indexer and `ask` import | outlines and find for symbol hits |
| `src/github` api, sync, store, token, types, fixture | pull request nodes in the graph, filled by `sgx github sync` |
| `src/v2` | the product |

Three things v2 borrowed from v1 move into `src/v2`: `selfCommand`, `shellQuote` and
`assertWithinRepo` (from `src/claude/init.ts`), `cleanPrompt` (from `src/recall/transcripts.ts`), and
the UI theme helpers and stylesheet (from `src/ui/web`).

## What goes

`src/claude`, `src/mcp`, `src/map`, `src/ui`, `src/recall`, `src/improve`, `src/telemetry`,
`src/lookup`, `src/context`, `src/workspace`, `src/semantic` and `src/sources` (the indexer re-applied
stored edge verdicts and skipped mirrored sources; nothing writes either any more), `src/terms.ts`
(its stemmer moved to `src/v2/text.ts`), every other file under `src/` that v2 doesn't reach,
`mod/`, the A/B, bench, e2e and context-eval harnesses and their fixtures, v1's docs, and the
dependencies only those used (`@xyflow/react`, `elkjs`, `@cosmos.gl/graph`, `@tanstack/react-router`,
`jevlang` and five more). Tests of removed code go with it; tests of kept engine files stay when they
don't drive a removed command.

The landing page stays and is rewritten for v2 (`scripts/site-content.ts`, `scripts/og-card.html`):
it is generated from the README, so the old page could not build against the new README.

## The command line

`sgx` runs `src/v2/cli.ts` directly, plus `sgx index` (index or refresh, for scripts and CI) and
`sgx github sync`. `sgx help` lists them. Nothing answers to a v1 command name; an unknown command
names the nearest one and exits 2. `sgx hook` is the exception that tolerates v1: whatever follows it
is ignored, so a repository v1 wired gets v2's hook rather than a failing one.

## Checks

`bun test`, `bun run typecheck`, `sgx ask`, `sgx brief`, `sgx review`, `sgx ui` against this
repository, and the UI in Chrome.
