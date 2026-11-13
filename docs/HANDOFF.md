# Handoff: get sgx ready to publish on its own

Start Claude Code in this repository and give it this file:

```bash
cd ~/workspace/sgx
claude "Read docs/HANDOFF.md and carry it out to the end."
```

## Goal

sgx becomes a package a stranger can install and use without this checkout and without dagr:
`bunx sgx.sh init --claude` works from npm, the repository is safe to make public, and the bugs
listed below are fixed. Publishing to npm and making the GitHub repository public are Tim's to
trigger. Prepare both, run the dry runs, and stop there.

## Where things stand

- `main` is one commit ahead of `origin/main`: `f39aef9`, which adds `sgx symbols <path>... --json`
  (symbols with their body hashes). dagr's `feat/sgx` branch depends on it. Keep the command and its
  output shape (`{ path, qualname, kind, line, end, hash, exported }`).
- `package.json` has `"private": true`, no `license`, no `files`, and `bin` pointing at
  `src/cli.ts`. `sgx.sh` is not on npm, so the README's install lines fail today.
- There is no `LICENSE` file. Use MIT, like Tim's other packages, unless he says otherwise.
- The GitHub repository is private.
- `.env.local` holds a Vercel token and is ignored by git. Nobody has scanned git history for
  secrets yet.
- Tracked files that should not ship in a package or sit in a public repository without a look:
  `.ship/`, `.taste/`, `.cairn/`, `.superpowers/`, `.worktrees/`, `.vercel/`, `.DS_Store`.
- `sgx` on this machine is `~/.local/bin/sgx`, a link to this working tree. dagr's dev server on
  `:3611` (worktree `~/workspace/dagr-sgx`) calls it live, so a broken working tree breaks that
  server. Keep `main` runnable between commits.

## Bugs and gaps found while building dagr on top of sgx

Each of these was hit in practice. Reproduce it first, fix it, add a test.

- Two sgx commands started at the same time in one checkout fail while the index refreshes. dagr
  works around it by running one command at a time and retrying once. sgx should wait on the lock or
  answer from the last index, the way one-off commands already do under the UI's watcher.
- `sgx digest` counts a commit once per file it touched, so per-area commit counts are too high.
- `sgx handoff` has no `--json`. Every other command does.
- `sgx brief <paths>` where every path is missing treats the arguments as a question and returns a
  different JSON shape. A caller asking about paths should get the paths shape, with empty results.
- Path arguments are not confined to the repository: `..` and absolute paths outside the root are
  accepted by `symbols`, `brief` and `graph`. Refuse them.
- `sgx sessions` takes about 0.7s cold in a repository with no sessions of its own, because it skims
  every Codex rollout on the machine. Filter by working directory before reading file bodies.
- Sessions report whether tests passed, never how many. If the runner's summary has counts, keep
  them (`passed`, `failed`, `total`).
- A test file that runs zero tests exits 0 and counts as passed.
- The JSON shapes are undocumented and unversioned. dagr validates them loosely for that reason.
  Document each command's `--json` output in `docs/`, and add a test per command that fails when a
  documented field disappears.

## Packaging

- Remove `private`, add `license`, `repository`, `homepage`, `bugs`, `keywords`, `engines` (Bun
  1.4+), and a `files` list that ships only what the CLI, the MCP server, the hooks and the web UI
  need at runtime.
- Decide how the package runs. Today `bin` is TypeScript run by Bun, and the tree-sitter WASM, the
  parse worker and the UI are found relative to the source. Check that all of it resolves from an
  installed package: `bun pm pack`, install the tarball into an empty directory outside this
  checkout, and run `init --claude`, `index`, `ask`, `brief`, `review`, `sessions`, `symbols`,
  `ui` and `mcp` against a scratch repository there. `bunx` from a tarball must work too.
- `bun run build` makes a standalone binary. Decide whether releases attach it, and write down the
  answer in `docs/development.md`.
- CI on push: type-check, tests, and the pack-and-install check above. Add a release workflow that
  publishes on a version tag, left disabled or gated on a secret Tim adds.
- `npm publish --dry-run` and paste its file list into the final report.

## Making the repository safe to open

- Scan the whole git history for secrets (tokens, keys, `.env` contents, private URLs, the Postgres
  connection string from Tim's global instructions). Use a scanner (`gitleaks` or `trufflehog`) and
  read its findings rather than trusting a clean exit. If anything is in history, stop and report
  it: rewriting history and rotating keys is Tim's decision.
- Agent transcripts and prompts must not be committed. Check `.sgx/`, `.ship/`, `.taste/`, fixtures
  under `test/fixtures/` and `docs/v2/benchmarks/` for real prompts, names, emails or paths under
  `/Users/tim`, and replace them with synthetic ones.
- Untrack the tool directories listed above and ignore them, unless a file in them is needed.
- Screenshots in `docs/v2/previews/` show this repository's own sessions. Check what the prompt
  text in them says before they go public.

## Docs

- The README is the reference for voice. Keep its shape: name the operation, show the command with
  output that was produced by running it, then state behaviour, defaults and limits. Rerun every
  example and replace output that no longer matches.
- Add: installing from npm, the `symbols` command, the JSON output reference, a short section on
  using sgx from another program (dagr is the example: it shells out with `--json`), `CHANGELOG.md`
  starting at the first published version, and `CONTRIBUTING.md` only if it says something
  `docs/development.md` does not.
- The name collides with Intel SGX in search. Say what sgx is in the first line of the README and
  the package description, and leave the name alone unless Tim asks.

## Improvements worth making, in this order, after the above

- Hook support for Codex and opencode beyond what exists, if their hook APIs allow it now. Check
  their current docs before assuming.
- `ask` is lexical. Do not add embeddings or a service; improve ranking only where a test shows a
  wrong first answer.
- The review packet analyses the first 60 changed symbols. Raise or remove the limit if it is cheap.

Do not start these until packaging, the bug list and the safety pass are done and green.

## Rules

- Tim owns this repository; make architectural calls yourself. Ask only for: publishing, making the
  repository public, rewriting history, rotating a secret, spending model credits (the memory
  benchmark `bun run memory-ab` does).
- Write a short plan in `docs/` before building, then follow it. Keep tests to critical paths and
  edge cases. Keep docs and tests current with every change.
- `bun run typecheck` and `bun test` pass before every commit. Commit in small conventional
  commits on `main` or a branch; do not push unless Tim says so.
- Verify the web UI in a browser after any change that touches it. Start it on a free port; do not
  stop servers you did not start.
- Never put Tim's name, email or project names in requests to outside services.
- Writing: plain maintainer voice, no em dashes, no emojis, no marketing words, no numbered section
  prefixes. Never invent output.

## Done when

- The tarball installs and runs outside this checkout, and CI proves it.
- Every bug above has a test and passes.
- The history scan is clean, or its findings are in the report with nothing rewritten.
- `npm publish --dry-run` output and the list of what Tim still has to do (publish, flip the
  repository public, add the release secret) are in the final report.
- dagr still works against it: in `~/workspace/dagr-sgx/packages/dagr`, `bun test test/code.test.ts`
  passes with the new sgx on PATH.
