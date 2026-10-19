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
defaults to the caller's repository.

## The gate

`bun run typecheck` and `bun test`; CI runs both on push, and builds the landing page.
`bun run memory-ab` reruns the memory benchmark against Claude Code (it spends credits; see
docs/v2/agents.md).

## Layout

`src/v2/` is the product: the CLI (`cli.ts`), notes, sessions, the atlas, ask, brief, review, the
graph, hooks, the MCP server, init and eject, the relay, and the web UI in `src/v2/web/`. The rest of
`src/` is the engine it runs on: `parse` (tree-sitter), `index` (files, symbols, edges, search),
`flavors` (framework conventions), `db` (the SQLite schema), `git` (history mining), `watch` (keeps the
index current), `analysis` (diffs, impact, documents) and `github` (pull request sync).
