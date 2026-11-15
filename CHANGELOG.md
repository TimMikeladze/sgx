# Changelog

Each published version of the `sgx.sh` package. Changes to the `--json` output are listed under the
version that made them; see docs/json.md for what counts as breaking.

## Unreleased

- `sgx ui` is rebuilt as four sections: Explore (the project, an area, a file's source with its notes,
  callers and links to definitions), Memory, Agents and Review, with a palette on `⌘K` that finds by
  name and asks. The earlier routes redirect. See docs/v2/ui.md.
- The UI server adds `/api/tree`, `/api/source`, `/api/wiring` and `/api/tool`; `/api/area`,
  `/api/session` and `/api/note` carry more fields. No `--json` output changed.

## 0.1.0

First version on npm.

- Commands: `init`, `eject`, `ui`, `ask`, `brief`, `symbols`, `graph`, `areas`, `gaps`, `note`,
  `notes`, `accept`, `retire`, `answer`, `distill`, `reanchor`, `sessions`, `review`, `handoff`,
  `digest`, `relay`, `github sync`, `index`, `import-v1`, `mcp`, `hook`.
- Every command takes `--json`, `handoff` included. The output of each is in docs/json.md.
- Test commands in a session carry `passed`, `failed` and `total` when the runner printed a summary;
  a run of zero tests is not a pass.
- Commands started at the same time in one checkout wait for one index refresh instead of failing.
- `symbols`, `brief`, `graph` and the MCP `brief` tool refuse paths outside the repository.
- `brief` on paths that aren't indexed returns empty briefs in the paths shape.
- `digest` counts a commit once per area.
- `init` from an installed package writes `sgx` or `bunx sgx.sh` into hooks and MCP entries.
- `sgx ui` is styled when run from any directory.
- `init --codex` wires `UserPromptSubmit` too, and adds it to a config wired before.
- `init --opencode` on opencode 2 writes a plugin for its `{ id, setup }` API that appends a file's
  notes to read, edit, write and patch results.
- `review` analyses up to 1000 changed symbols instead of 60.
