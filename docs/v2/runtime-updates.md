# Keeping a live checkout current

Detect changes to the local SGX installation from files on disk. New MCP sessions should
survive upgrades. Older sessions cannot run a monitor they never loaded. Give their users a visible
warning with the action needed to reconnect.

- [x] Detect a changed installation and older local MCP processes for this checkout. Report failures in doctor, the session hook and the dashboard.
- [x] Keep the MCP connection open, finish in-flight work, validate the replacement, then announce tool changes. Preserve the working server if replacement fails.
- [x] Reconcile the on-disk checkout with its index at startup and recover from missed file events. Verify upgrades, failure recovery, warnings and packaging.

## Which session gets a warning

- [x] Keep all checkout connections visible in doctor and the dashboard. Identify the host for older connections when possible.
- [x] Send a connection warning through a hook only when the hook and MCP server share the same Claude Code or Codex process. Skip connections with unknown owners. Keep index refresh decisions checkout-wide.
- [x] Verify a fresh Claude session stays quiet with older Codex connections, and test two separate Claude processes.

## What users see

Run `sgx doctor` from the checkout to see older process IDs, the number of managed MCP connections
and any outstanding warnings. The dashboard checks every 30 seconds and links to Agents. The
session hook sends a [Claude Code system message](https://code.claude.com/docs/en/hooks) and includes
the same warning in agent context. Hosts decide which hook fields they display. The check runs at
most once per minute per indexed session. The same message is suppressed while it remains in the
session ledger. The dashboard keeps the warning visible until the issue clears.

On macOS and Linux, SGX follows the parent processes of the hook and server to find the nearest
Claude Code or Codex process. A single process may own several connections. If SGX cannot identify
the owner, only the dashboard and doctor report the connection problem. They also show updates
waiting for automatic reload. The hook stays quiet during that wait.

| Warning | Action |
| --- | --- |
| Older connections | Reconnect SGX through Claude Code's MCP menu or restart affected Codex sessions once. |
| Waiting for an update | Allow the active tool call and installation to finish. |
| Replacement failed | The previous tools remain available if healthy. Check the installation if retries continue to fail. |
| Stale index | Allow the incremental refresh to finish or run `sgx index` to refresh now. |
| Dashboard changed on disk | Refresh the page once the daemon has reloaded (within 20 seconds). |

## Available updates

- [x] Check the npm `latest` tag for `sgx.sh` or GitHub's public `main` tip for an SGX source
  checkout. Share one check per source every 12 hours across projects. Send no project or session data.
- [x] Run checks outside the hook response path. Skip network access in offline mode. Limit request
  time and ignore failures. Never install a package, fetch into a repository or modify a checkout.
- [x] Show an available update in the dashboard and doctor until installed. Remind Claude Code
  and Codex once each every 12 hours while behind, even if the version hasn't changed. Verify
  concurrent checks, repeat notifications, recovery and installation changes.

An enabled MCP server checks in the background. Dashboard startup, health polling and
`sgx doctor` also check when due. Only the CLI doctor waits for the response (up to 2.5 seconds).
Session start and prompt hooks can launch a detached check and show cached results immediately.
A cold first check may therefore surface on the next prompt. Nothing runs on a sleeping machine.

Checks use a fixed public metadata URL for npm or GitHub. The Git reminder applies to the
official SGX checkout on `main`. SGX compares the upstream commit with local history. If the new
commit is absent locally, it checks that the local branch hasn't advanced beyond the tracking
branch before suggesting a fast-forward. It never sends the local commit ID to GitHub.

The SGX config directory holds `updates.db` with the last check time and latest known version or
commit per source and the last reminder time per host and source. Concurrent starts share the
same interval. Failed requests leave the last known result intact and retry after 12 hours.
Set `SGX_UPDATE_CHECK=0` or `SGX_OFFLINE=1` to turn off checks and reminders. Automated tests
and CI skip live requests. Local MCP reloads and index checks continue independently.

## How reload works

Since the shared daemon (docs/v2/shared-mcp.md), the host's stdio connection belongs to a relay that
loads no tools. The daemon reloads itself: it polls the installed build every ten seconds, and after
two matching observations of a new one it starts a successor that binds the same port with
`reusePort`, then signals the old daemon to finish its calls and exit. A successor that fails to load
exits before signalling; the old daemon keeps serving, adds a warning to tool answers and retries
in 30 seconds.

What follows describes the in-process supervisor, which still runs under `SGX_MCP_MODE=local`.

The process connected to the host owns the stdio connection. It serves tools in-process through a
local MCP client until an update requires a fresh implementation. It checks the local installation
and tool settings every ten seconds and when the client requests a fresh tool list. A source install
uses package and source file metadata. A compiled install uses the executable. This covers local edits
without a version bump. Local reload works even when remote checks are disabled.

Two observations of a changed build allow a multi-file update to settle. Once calls finish, SGX
launches the same entry point in a subprocess, initializes it and checks its tool list. It switches
only after those checks succeed. The old implementation closes after the switch. A failed replacement
leaves the previous implementation available and triggers retries at roughly 30-second intervals.
SGX announces a changed tool list over MCP. If the client caches tools, reconnect it. Changing the
host environment, moving to a different install path or upgrading the connection manager itself also
requires a reconnect. SGX never terminates another host's process.

Managed connections publish a PID, build fingerprint, check time and warning under the local SGX
config directory in `servers/<checkout-id>/`. Diagnostics ignore dead processes and records older
than 90 seconds. For older connections, detection is best effort on macOS and Linux. It compares
process start time with installation modification time and matches the same MCP command and working
directory. It can miss a different executable or working directory. Touching source files can trigger
a warning even if the content did not change.

## Index freshness

Each active dashboard project and MCP backend reconciles existing files, new files, deletions and
index format changes on startup. File events handle ongoing work. A five-minute incremental pass
catches missed events. An enabled hook with an existing stale index and no managed MCP connection
can also start an offline refresh at session start or the first prompt. That pass skips embeddings.
A checkout with no active session or dashboard stays idle until next use. Disabled projects do not
start an index through the hooks or MCP.
