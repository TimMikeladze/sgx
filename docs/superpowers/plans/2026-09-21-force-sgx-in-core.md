# Force sgx over bash, from the core

Session evidence (2026-09-21, opencode in jev-lang): the guard denied in-repo greps
correctly, but the agent still fell back to bash for everything outside that.

## Leaks found

1. **The opencode plugin drops `nudge`.** `opencodePlugin()` throws only on `deny`.
   A Glob/`ls` over indexed code gets a nudge whose advice no one ever reads — the
   one channel opencode reliably gives the model is the before-hook throw
   (docs/opencode.md).
2. **The plugin ignores the bash tool's `workdir`.** It passes `cwd: directory`
   (the project root) always, so a bash call with `workdir:` elsewhere resolves
   paths against the wrong root and can slip past the guard or mis-target it.
3. **Sibling repositories are unregistered.** `~/workspace/sgx` has a graph but no
   registry entry, so every grep/cat/Read over it from jev-lang is allowed. The
   registry is the sanctioned mechanism (`sgx repo scan`); it just was never run.

## Changes

- `src/claude/opencode.ts` — plugin template:
  - throw on `nudge` as well as `deny` (the reason says what to use instead);
  - take the guard's cwd from `output.args.workdir` when the tool provides one.
- Tests beside the existing `opencodePlugin` assertions in
  `src/claude/transparent.test.ts`.
- `docs/opencode.md` and `docs/guard.md`: say the plugin blocks on nudge too, and
  that it honours `workdir`.
- Register the workspace's repositories: `sgx repo scan ~/workspace`.
- Regenerate the live plugin: `sgx init --opencode --global` from jev-lang.

## Verification

- `bun test` and `tsc --noEmit` in sgx.
- Guard probes: nudge payload returns `nudge`; regenerated plugin contains the new
  handling; `sgx repo list` shows both repos; a cross-repo grep probe from
  jev-lang is denied through the sibling graph.

## Shipped (2026-09-21)

All of the above, plus one bug the work surfaced: `addRepo` failed the whole
`repo scan` on a slug collision between two roots (UNIQUE(project_id, slug));
the later repo now takes a `-2` suffix. 631 tests pass, typecheck clean, the
live plugin regenerated, `dist/sgx` rebuilt, and 30+ workspace repositories
registered.

## Round 2 (2026-09-21): ls/Glob answered in the same turn

Blocking a listing with advice still cost a turn. Now the answer *is* the
listing, like Grep's content mode:

- `CodeIndex.list` — the indexed files under a directory, from the guard's
  read-only index.
- `listing()` (guard.ts) — renders it: paths, line counts, directories at the
  level the call reads (`ls` one level, `find`/`**` recursive, a Glob's own
  pattern applied), capped at 200 entries.
- Classic guard: a denied bash `ls`/`find` and a nudged Glob carry the listing
  in the reason — opencode's plugin throws it, Claude Code attaches it as
  context.
- Transparent mode: `answerGlob` denies Glob/`ls`/`list_directory` with the
  listing as the reason, exactly as `answerGrep` answers content greps.

637 tests pass, typecheck clean, `dist/sgx` rebuilt; the plugin template is
unchanged, so no rewiring was needed.

## Round 3 (2026-09-21): fully uniform

Four asymmetries closed, so classic and transparent answer alike, from any
client, in any repository:

1. **Siblings everywhere.** `placePath` and `openSiblings` are extracted from
   `guard()` and shared: `answerGlob` *and* `answerGrep` now answer a path in a
   registered sibling from that repository's graph, with absolute paths in the
   answer (prefix re-rooted, not doubled — regression-tested).
2. **Multi-path listings.** `ls src docs` answers for every path named, not just
   the first.
3. **Transparent agrees with classic on `ls`/`find`/`tree`.** `decideShell`
   answers them in place (deny with the listing), instead of allowing them raw;
   `find -name` filters the walk with its basename semantics (`**/glob`).
4. **Negated globs.** `!**/small.ts` excludes instead of matching nothing.
5. **Search rewrites cross repositories too.** `decideShell` resolves search
   paths through `placePath`, so a grep over a registered sibling is rewritten
   with `--root` pinned to that repository, counted against its own graph.

638 tests pass, typecheck clean, `dist/sgx` rebuilt.
