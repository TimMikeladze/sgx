# Developing sgx

Everything here is for working on sgx itself. To use it, see the install section of the README.

## Build from a checkout

```sh
bun install
bun run build                 # standalone binary: dist/sgx, with WASM, the parse worker and the UI embedded
bun link                      # registers sgx -> src/cli.ts; requires this checkout and Bun
```

Use the absolute path to `dist/sgx` instead of `sgx` to run the compiled binary.

## Run the working tree

No build, no `bun link`, and the source you just edited:

```sh
bun run --silent sgx ask "how does review find tests"   # from this checkout
./scripts/sgx ask "how does review find tests"          # the same
cd /other/repo && /path/to/sgx/scripts/sgx brief src/x.ts   # against another repository
bun run dev                                             # the UI from source
```

`scripts/sgx` execs `bun <checkout>/src/cli.ts "$@"` and changes nothing else, so `--root` still
defaults to the caller's repository. On a checkout with no `node_modules` it runs
`bun install --frozen-lockfile` first: parse workers don't get Bun's auto-install, so without the
packages every worker fails to load and indexing falls back to one thread.

## The gate

`bun run typecheck` and `bun test`; CI runs both on push, then the pack check, and builds the
landing page and the binary. `bun run memory-ab` reruns the memory benchmark against Claude Code;
`bun run memory-ab --agents claude,codex` adds Codex (both spend credits; see docs/v2/agents.md).

`test/json-contract.test.ts` runs every command in docs/json.md against a fixture and fails when a
field the doc shows is gone. After adding a field, `bun run json-doc` rewrites the doc's examples.
Removing or renaming one is a major version.

## The pack check

```sh
bun run pack-check            # add --keep to leave the temp directory behind
```

Packs the npm tarball, installs it into an empty directory under the system temp dir, and runs `init
--claude`, `index` (with embeddings, so the optional `onnxruntime-node` and tokenizer must have
installed), `find`, `symbols`, `ask`, `brief`, `review`, `sessions`, `hook`, `ui` (fetches the page and
checks the CSS has Tailwind's utilities), `mcp` (initialize and `tools/list`) and `bunx` from the
tarball against a scratch repository. PATH is cut down to bun and the system tools, so `init` has to
write `bunx sgx.sh`. It catches anything that only resolves inside this checkout. The embedding model
comes from this machine's cache (`~/.cache/sgx/models`), so only the first run downloads it.

## How the package runs

The package ships the TypeScript source; `bin` is `src/cli.ts`, run by Bun. Tree-sitter's WASM and
the parse worker resolve relative to their source files. From a checkout the web UI is built
in-process by the sgx daemon (src/v2/web-routes.ts), because Bun only applies the Tailwind plugin to
an HTML import through the `bunfig.toml` in the current directory, which is the user's repository.
The bundle is built once, when the daemon starts. A change under `src/v2/web/` changes the build, so
the daemon hands off to a fresh one within 20 seconds; reload the page after that. `bun run dev`
follows the daemon's log.

React, Tailwind and the other UI packages are dev dependencies. `prepack` runs `bun run build-ui`,
which writes the bundle to `dist-web/`, and the package serves that when `bun-plugin-tailwind` isn't
installed. Keep UI-only packages out of `dependencies`: `bun-plugin-tailwind` has `bun` as a peer
dependency, so as a runtime dependency it installed a second copy of Bun for every user, and `npm`
scripts then ran that copy ahead of the one on PATH.

Releases don't attach the standalone binary. It is about 80 MB per platform and needs one build per
OS and architecture, and everyone the README targets already has Bun. `bun run build` still makes one
for local use, and CI builds it so the compile path keeps working. The binary has no embedding
runtime: `sgx find` there searches by keywords only.

## Publishing

Publishing is by hand, from a maintainer's machine. Write what changed under `## Unreleased` in
CHANGELOG.md, then:

```sh
bun run release               # pick the version; bumps, stamps the changelog, rebuilds the site, commits, tags v<version> and pushes
npm publish --dry-run         # check the file list
npm publish                   # prepublishOnly runs typecheck, tests and the pack check first
```

`release` is [bumpp](https://github.com/antfu-collective/bumpp). Before the prompt,
`scripts/release-prep.ts --check` stops it if CHANGELOG.md has no `## Unreleased` section (or a
section for a newer version), so a refused release leaves package.json alone. After the bump the
same script renames `## Unreleased` to `## <version>` and rebuilds the site (the page prints the
version).
`bun run release -- --release patch -y` skips the prompt.

## Layout

`src/v2/` is the product: the CLI (`cli.ts`), notes, sessions, the atlas, ask, brief, review, the
graph, hooks, the MCP server, init and eject, the relay, and the web UI in `src/v2/web/` ([v2/ui.md](v2/ui.md)). The rest of
`src/` is the engine it runs on: `parse` (tree-sitter), `index` (files, symbols, edges, search),
`flavors` (framework conventions), `db` (the SQLite schema), `git` (history mining), `watch` (keeps the
index current), `analysis` (diffs, impact, documents) and `github` (pull request sync).
