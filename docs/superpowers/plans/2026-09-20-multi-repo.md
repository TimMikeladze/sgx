# Plan — workspaces, projects, repositories, deep git/GitHub

Design: `docs/superpowers/specs/2026-09-20-multi-repo-design.md`.

Each step verifies with `bun test <file>` plus `bun run typecheck`; the last
step runs the whole suite, the e2e script and the UI through the browser.

1. **Migrations 6 (git) and 7 (github)** in `src/db/migrations.ts`.
   → verify: `bun test src/db` — a fresh graph reports schema version 7 and the
   new tables exist.
2. **Deep git mining** — `src/git/history.ts` (one `--numstat` pass yielding
   commits, files, authors, churn and co-change), `src/git/refs.ts` (branches,
   tags, remotes, working-tree status), `src/git/store.ts`.
   `src/git/mine.ts` keeps its exported shape and delegates.
   → verify: `bun test src/git` — churn and co-change unchanged on the history
   fixture; commits, authors and owners populated.
3. **`sgx git`** — `status`, `log`, `authors`, `branches`, `remotes`,
   `owners <path>`, text and `--json`.
   → verify: `bun test src/git` covers the renderers on the fixture repo.
4. **GitHub layer** — `src/github/types.ts`, `provider.ts` (interface),
   `mock.ts` (seeded, grounded in real commits/paths), `store.ts`, `sync.ts`,
   `review.ts` (PR → symbols → impact + check), `cli.ts`.
   → verify: `bun test src/github` — sync is deterministic for a slug, every
   mocked PR file exists in the repo, `pr` returns a real blast radius.
5. **Registry** — `src/workspace/registry.ts` (`$SGX_HOME/registry.db`,
   own migrations), `scope.ts` (flag → `RepoHandle[]`), `links.ts` (package
   publish/consume edges).
   → verify: `bun test src/workspace` — add/list/remove round-trips under a
   temp `SGX_HOME`; a link appears between two temp repos.
6. **Federation** — `src/workspace/federate.ts`: find, stats, hotspots,
   changes, impact (with cross-repo consumers), context (budget split).
   → verify: `bun test src/workspace` — two repos, one importing the other's
   package; federated find returns both, impact names the consumer.
7. **CLI wiring** — `workspace`, `project`, `repo`, `git`, `github` commands;
   global `--repo/--project/--workspace/--all`; existing commands run federated
   when the scope is wider than one repo.
   → verify: `bun test src/cli.test.ts` — no scope flag behaves exactly as before.
8. **UI** — server holds a scope of graphs, `?repo=` on every route, new
   `/api/workspace`, `/api/git`, `/api/github*`; repo switcher; `/workspace`,
   `/git`, `/github` screens.
   → verify: `bun test src/ui`, then the browser agent on a live server.
9. **Docs and tests** — `docs/spec.md` §§1,3,10,11 and the "Not in v0.1" list,
   `README.md`, `scripts/e2e.ts`.
   → verify: `bun test && bun run typecheck && bun run e2e`.
