# Auto-enrichment, from the core

Session evidence (2026-09-21, opencode in jev-lang): the semantic layer only
exists after someone runs `sgx enrich` by hand. `where` falls back to name
search, concept seeds never fire, and the person has to remember the command.

## The decision

Enrichment is incremental by body hash, so in steady state only new and edited
symbols are pending — cheap. But a first pass on a big repository is millions of
input tokens, so it must never fire unasked.

**Config-gated, off by default.** `sgx.json` gets `"enrich": "auto"`, written by
`sgx enrich --auto` (and removed by `sgx enrich --auto off`). No config, no
automatic model calls — the boundary in docs/spec.md §14 ("`sgx enrich` is the
only command that reaches the model") stays true in spirit: auto-enrichment is
the same pass, explicitly opted into per repository.

## Changes

- `src/index/config.ts` — `enrich?: "auto"` in `sgxConfig`, parsed leniently;
  `setEnrichMode(root, "auto" | "off")` rewrites sgx.json preserving other keys.
- `src/semantic/enrich.ts` — export `countPendingSubjects(graph)` (the same
  eligibility SQL as `pendingSubjects`, counted, without reading sources).
- `src/semantic/auto.ts` (new) — the whole policy in one place:
  - `planAutoEnrich(root, graph)`: `off` (config), `offline` (SGX_OFFLINE=1),
    `no-judge` (no key and no recorded fixture), `nothing-pending`,
    `already-running` (live pid in `.sgx/enrich.lock`), or `{ run: true,
    pending }`.
  - `spawnAutoEnrich(root)`: a **detached child** `sgx enrich --auto-run
    --root <root>`, stdio appended to `.sgx/enrich.log`. A child process, not
    an in-process call: the parent (often `sgx watch` or a short `sgx index`)
    must not block for minutes, and a separate SQLite connection with
    busy_timeout interleaves safely with watcher transactions.
  - `--auto-run` (hidden): takes the pid lock, runs the ordinary pass, releases.
  - `maybeAutoEnrich(root, graph, { force, announce })`: plan, spawn, announce.
- `src/index/cli.ts` — after a successful `sgx index`, `maybeAutoEnrich`; one
  line names the pending count and the log. Federated index does not spawn.
- `src/watch/cli.ts` — `--enrich` forces it on for this process; otherwise the
  config decides. After the initial index and after every committed epoch, a
  10 s quiet timer calls `maybeAutoEnrich`. Announced as one line per spawn.
- Help summaries for `enrich` and `watch`; docs/spec.md §7 and §14; README's
  enrich section.

## Non-goals

- No auto-enrichment from the per-command freshness pass (`withFreshGraph`):
  every short command refreshes, so that would call the model constantly.
- No `--edges`/precision pass in auto mode; symbols only.
- Federated (`--all`) auto-enrichment: each repo opts in on its own `sgx index`.

## Verification

- `bun test` (new: config parse/write, plan gating, lock acquire/release with a
  dead pid, `enrich --auto` round-trip through `main`, index/watch wiring with a
  stubbed spawner) and `tsc --noEmit`.
- Live: `sgx enrich --auto` in a temp repo, `sgx index` after an edit spawns the
  child; `.sgx/enrich.log` shows the pass; second index with nothing pending is
  silent; `sgx enrich --auto off` removes it.

## Shipped (2026-09-21)

Everything above, verified live against the mini fixture with the recorded
judgements as judge (no network): `--auto` writes the setting preserving
`rules`; `sgx index` spawned the child ("auto-enriching 32 symbols"), the log
recorded `judged 32 of 32`, the lock was released; an edit re-enriched exactly
the one changed symbol; `--auto off` removed the key and the next index was
silent. `bun test` 637 pass, `tsc --noEmit` clean, site rebuilt
(`bun run site`) because it quotes the README's new example.

