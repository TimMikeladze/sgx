# Enabled projects

With sgx wired into Claude Code once for the user (`sgx init --global`: `~/.claude/settings.json`
hooks and a user-scope MCP server), `sgx hook` and `sgx mcp` run in every repository Claude opens and index each one. The
enabled list limits them to the repositories named in it.

## What it does

`~/.config/sgx/config.json` (the same directory as `projects.json`: `$XDG_CONFIG_HOME/sgx` when set,
`SGX_CONFIG_DIR` overrides both) can hold a list:

```json
{ "enabled": ["~/workspace/sgx", "~/workspace/devbar", "~/clients"] }
```

- Without an `enabled` key, sgx runs in every repository except those in `disabledProjects`. A teammate's clone with
  committed `init` wiring keeps working without any config.
- A list: `sgx hook` and `sgx mcp` run only in a repository whose root is an entry or sits under
  one. `~/clients` covers every repository below it; a worktree under an enabled repository is
  covered by that repository. Matching compares real paths on a path-separator boundary, so
  `~/a/foo` doesn't cover `~/a/foobar`.
- An empty list: sgx runs nowhere.
- A file that isn't valid JSON, or an invalid `enabled` or `disabledProjects` array: sgx runs nowhere,
  and `sgx enabled` prints why. A typo in the file shouldn't switch sgx on in every repository.

The list applies to every `sgx hook` and `sgx mcp` on the machine, wired per repository or for the
user. Every other command (`ask`, `ui`, `index`, …) runs anywhere: running one is the choice.

## Outside the list

- `sgx hook` reads its stdin, prints nothing and exits 0 before opening the index, so no `.sgx/` is
  created.
- `sgx mcp` serves an MCP server with no tools and doesn't index, watch, embed or join the relay.
  Exiting instead would show a failed server in every repository outside the list.

## Commands

- `sgx enable [path]` adds the git top level of `path` (default: this repository). A directory
  outside git is added as it is, which covers the repositories below it. The first `enable`
  creates the list, so sgx stops running everywhere else.
- `sgx disable [path]` removes it. With no list there is nothing to remove from, so it says so and
  exits 2. A repository covered through a parent entry can't be removed on its own; it names the entry.
- `sgx enabled` prints the file, the entries and whether this repository is covered.
- `sgx enabled --prune` drops `enabled` and `disabledProjects` entries whose directory no longer
  exists, and lists what it dropped.
- `sgx status` (and `/sgx` in Claude Code) says whether this checkout is on and which entry, exception
  or missing entry decides it.
- `sgx init --global` doesn't add anything to the list.
- `sgx init` adds the repository to the list when a list exists, since running `init` there is the
  intent to use sgx in it.

## Limits

- The list is per machine. It isn't shared with teammates or committed.
- The hook reads the list on every call. A managed MCP connection checks before serving a tool and
  polls every ten seconds. If a host caches the previous tool list, reconnect SGX.
- A repository wired by `init` and wired for the user runs the hook twice. The list doesn't change
  that.

## Project toggle

Run `sgx toggle` anywhere inside a Git checkout to turn its hooks and MCP tools on or off.
Run `sgx toggle ../another-project` to switch a different checkout. Both forms resolve the
Git top level, report the new state and leave the index alone. Outside Git, supply a checkout
path. Use `sgx enabled` to inspect the current state without changing it.

With a list, toggling adds or removes a direct entry. Entries cover nested checkouts.
When a parent entry or the default enables the checkout, toggling off instead adds its exact
root to `disabledProjects`. That exception applies only to the named checkout. Toggling
back on, enabling it explicitly or running `sgx init` there clears the exception.
`sgx across --enabled` excludes disabled checkouts. See [runtime updates](runtime-updates.md)
for how connected clients refresh their tool lists.
