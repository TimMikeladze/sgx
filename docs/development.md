# Developing sgx

Everything here is for working on sgx itself. To use it, see the install section of the README.

## Build from a checkout

```sh
bun install
bun run build                 # standalone binary: dist/sgx, with WASM, workers and UI embedded
bun link                      # registers sgx -> src/cli.ts; requires this checkout and Bun
```

Use the absolute path to `dist/sgx` instead of `sgx` to run the compiled binary.

## Run the working tree

No build, no `bun link`, and the source you just edited:

```sh
bun run --silent sgx find login   # from this checkout (`--silent` drops bun's banner)
./scripts/sgx find login          # the same
cd /other/repo && /path/to/sgx/scripts/sgx source list   # against another repository
```

`scripts/sgx` execs `bun <checkout>/src/cli.ts "$@"` and changes nothing else, so
`--root` still defaults to the caller's repository.

## The gate

`bun run typecheck`, `bun test`, `bun run e2e`, `bun run eval:context --min-recall` and
`bun run bench --check`. CI runs each on push except the benchmark. The end-to-end run drives the
compiled binary in temporary fixture copies with its own registry home and the network off.
