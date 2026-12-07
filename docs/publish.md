# Publishing sgx on its own

Working plan for docs/HANDOFF.md: sgx installs from npm and runs without this checkout or dagr.
Publishing and making the repository public stay with Tim; everything up to the dry runs is here.

## How the package runs

The package ships TypeScript source and `bin` stays `src/cli.ts`, run by Bun 1.4+. No build step
between `bun pm pack` and a working install.

Three things only resolved from this checkout, and how each is fixed:

- The web UI. `src/v2/web/index.html` was an HTML import bundled by `bun-plugin-tailwind`, which
  Bun only loads from the `bunfig.toml` in the current directory. Run from any other directory
  (`~/.local/bin/sgx` in dagr, or an installed package) the CSS came out unprocessed and the UI
  unstyled. From a checkout `sgx ui` builds the UI in-process with `Bun.build` and the Tailwind
  plugin (about 0.2s), and `base.css` imports Tailwind with `source(none)` so it scans
  `src/v2/web/` instead of the caller's directory. The package ships the bundle prebuilt in
  `dist-web/` (`prepack` runs `bun run build-ui`), so React and Tailwind are dev dependencies. The
  compiled binary keeps the HTML import, which `bun build --compile` bundles at build time.
- The command `init` writes into hooks and MCP entries. From a checkout it stays `bun <checkout>/src/cli.ts`.
  From an installed package (the path runs through `node_modules` or Bun's install cache) it is
  `sgx` when `sgx` is on PATH, else `bunx sgx.sh`, so a bunx cache path never lands in a committed
  settings file.
- Tree-sitter WASM and the parse worker are imported relative to their source files and already
  resolve from `node_modules`. The pack check proves it.

The standalone binary (`bun run build`) is not attached to releases for now: it is 80 MB per
platform, needs one build per OS and architecture, and npm plus Bun covers everyone the README
targets. Recorded in docs/development.md.

## Bugs from dagr

Each gets a reproduction, a fix and a test.

- Concurrent commands on one checkout. Cause: `busy_timeout` was set after `journal_mode = WAL`, so
  a second process opening a fresh database failed at once; migrations and index refreshes then raced
  on the same rows. Fix: busy timeout first, migrations under `BEGIN IMMEDIATE` with a re-check,
  `graph.tx` immediate, and a per-repository index lock (`.sgx/index.lock`, pid inside, stale when
  the pid is gone) that a second refresher waits on before refreshing incrementally itself.
- `digest` area commit counts: count distinct commits per area, not commit-file rows.
- `handoff --json`: split `renderHandoff` into `buildHandoff` (data) and the Markdown renderer.
  Text output is unchanged; dagr reads it.
- `brief` with only missing paths: arguments that look like paths (no whitespace, a `/` or an
  extension) get the paths shape with empty results. A quoted task still gets the ask shape.
- Paths outside the repository: one `repoPath(root, arg)` used by `symbols`, `brief` and `graph`
  refuses `..` escapes and absolute paths outside the root, exit 2.
- `sessions` cold time: read the first 64 KB of each Codex rollout and check its first `cwd`
  before reading the rest.
- Test counts: `passed`, `failed`, `total` on a test command when the runner's summary has them
  (bun, jest, vitest, pytest, cargo). A run with zero tests is not a pass.
- JSON shapes: docs/json.md documents each command's `--json` output with an example produced
  from the test fixture. A test runs each command against the fixture and fails when a documented
  field is missing. Shapes follow the package version: fields are added in minor releases, removed
  or renamed only in a major one.

## Packaging

- package.json: drop `private`, add `license` (MIT), `repository`, `homepage`, `bugs`, `keywords`,
  `engines.bun >= 1.4.0`, and `files`: `src` without tests and fixtures, `README.md`, `LICENSE`,
  `CHANGELOG.md`.
- `scripts/pack-check.ts`: `bun pm pack`, install the tarball into an empty temp directory outside
  the checkout, make a scratch git repository, run `init --claude`, `index`, `ask`, `brief`,
  `review`, `sessions`, `symbols`, `ui` (fetch the page and its CSS) and `mcp` (initialize and
  list tools), and `bunx` from the tarball.
- CI: typecheck, tests, pack check on push. No release workflow: Tim publishes by hand from his
  machine, and `prepublishOnly` runs the type-check, the tests and the pack check first.

## Safety pass

- gitleaks over the full history; read each finding.
- Untrack and ignore `.ship/`, `.taste/`, `.cairn/`, `.superpowers/`, `.worktrees/`, `.vercel/`,
  `.DS_Store`.
- Replace real prompts, names, emails and `/Users/tim` paths in fixtures and benchmarks with
  synthetic ones; look at every screenshot in docs/v2/previews/.

## Order

Bugs, then packaging, then the safety pass, then docs, then the improvements listed in the handoff.
`bun run typecheck` and `bun test` pass before every commit; `~/.local/bin/sgx` runs this tree, so
no commit leaves it broken.
