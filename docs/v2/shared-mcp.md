# One MCP server for every session

Every Claude Code and Codex session used to start its own `sgx mcp` over stdio. Each one opened
the index, ran a watcher and an index worker, and loaded the embedding model. 26 open sessions
meant 26 copies of all of that, and none of them had picked up new code.

Now one long-running process, the sgx daemon, serves MCP and the web UI for every project on
this machine. `sgx mcp` stays the command hosts launch, but it's a relay: it passes JSON-RPC lines
from stdin to the daemon over HTTP and writes the answers back. It loads no index and no model.

## Pieces

- `src/v2/daemon.ts`: the daemon's lifecycle. Lock, port, `daemon.json`, build watch, handoff to
  a successor, `ensureDaemon()` for clients that need one running.
- `src/v2/server.ts`: the existing UI server, now multi-project by root as well as by id. Adds
  `POST /mcp` and `GET /api/daemon`. Projects other than the home one close after 30 idle minutes.
- `src/v2/mcp.ts`: `handleMcpRequest()` answers one HTTP request with a fresh stateless
  `McpServer` for the request's project.
- `src/v2/mcp-relay.ts`: the stdio relay. Falls back to an in-process server when the daemon
  can't be started, and moves back to the daemon once it answers.
- `src/v2/cli.ts`: `sgx serve [stop|status]`, `sgx mcp` runs the relay, `sgx ui` makes sure the
  daemon runs and prints the project's URL.

## Decisions

Stateless MCP over HTTP. Each POST builds a server and a transport, answers, and drops both
(`enableJsonResponse`, no SDK session). So a restarted daemon has no sessions to lose and clients
never see a 404 for an old `Mcp-Session-Id`. The costs: no server-initiated requests (sgx makes
none) and no `tools/list_changed` from the daemon itself. The relay sends that notification when
the build in the daemon's `x-sgx-build` response header changes.

Which project a request is for comes from the `x-sgx-root` header, then `?root=`. The relay sets
the header from its working directory. A direct HTTP client sets it in its config. A request
without one gets a JSON-RPC error that says so. The root is resolved to its git top level and must
be an existing directory; an sgx-disabled root gets an empty tool list, like the stdio server did.

Who wrote a note: the relay forwards the client name from `initialize` (`x-sgx-client`) and the
host session id from its environment (`x-sgx-session`, `CLAUDE_CODE_SESSION_ID` or
`CODEX_THREAD_ID`). The hook's "already shown" ledger is untouched: hooks still run per call
with the session id on stdin.

Restart without dropping a request. The daemon polls the installed build every 10 seconds (same
`installedBuild()` as before). After two matching observations of a new build it spawns
`sgx serve --takeover <pid>`. The successor loads every module, then binds the same port with
`reusePort` and signals the old daemon (SIGUSR2). The old one stops accepting, finishes in-flight
requests (30 seconds at most) and exits. Measured on macOS 27: with two sockets bound, the newer
one gets new connections, and stopping the old one drops nothing. If the successor fails to load,
it exits before signalling, the old daemon keeps serving and retries in 30 seconds.

A foreground `sgx serve` hands off to a successor that inherits its terminal and process group,
so its logs stay in the same terminal and Ctrl-C still stops it.

One daemon per machine. `daemon.json` in the sgx config dir holds pid, port and build. A start
takes `daemon.lock` (exclusive create, stale when its pid is dead), so two relays racing to start
one can't both bind with `reusePort`. If 4827 is taken by another app the daemon tries the next
ports and records the one it got.

Crash recovery. A relay that can't reach the daemon starts one and retries the request for up to
15 seconds. The session hook restarts a daemon whose `daemon.json` names a dead pid. Both paths
start it detached, logging to `daemon.log` in the config dir.

Direct HTTP for Claude Code, optional. Claude Code can connect with `"type": "http"`. Its
`headersHelper` runs in `~/.claude` for user-scope servers, so it can't see the project; the root
comes from env expansion in `headers`. Checked with Claude Code 2.1.353 and `--mcp-config`:
`${PWD}` expands to the launch directory, `${CLAUDE_PROJECT_DIR}` stays literal (the daemon rejects
a root containing `${`). Codex keeps the relay.

The old supervisor stays behind `SGX_MCP_MODE=local` as an escape hatch.

## Checklist

- [x] Spec
- [x] Daemon lifecycle: lock, port, daemon.json, build watch, takeover
- [x] `/mcp` and `/api/daemon` on the UI server, projects by root, idle close
- [x] Stdio relay with local fallback and list_changed on build change
- [x] CLI: `sgx serve`, `sgx mcp`, `sgx ui`; hook revives a dead daemon; doctor shows the daemon
- [x] Runtime status counts relays as managed, so they aren't reported as "older connections"
- [x] Tests: takeover keeps serving, relay round trip, root header required
- [x] Docs: README, runtime-updates.md, CHANGELOG
- [x] Verify live: Claude Code session through the relay, direct HTTP with env-expanded root
