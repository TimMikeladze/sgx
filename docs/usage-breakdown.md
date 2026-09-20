# Usage, broken down by agent, repository and project

`sgx usage` answered one question — how is sgx used *here* — with one breakdown, per tool.
Two dimensions were missing, and one of them was missing from the recording, not only from
the query.

## What is recorded

`tool_calls` gains a `client` column (migration 15), backfilled from `tool_sessions`. Two
reasons it is on the call rather than read through the session:

- A CLI session is `cli:<ppid>`: one shell, many runs. Its agent is known per run, from the
  environment, and a session row only carries whichever agent wrote it first.
- Grouping and filtering by agent is then one table and one index, the same shape as `tool`.

`src/telemetry/agent.ts` names the agent from the environment for the CLI surface:
`SGX_CLIENT` wins, then Claude Code (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`), Codex
(`CODEX_*`), fx (`FX_*`), Cursor, Aider, Gemini CLI; anything else is `shell`. The MCP
surface keeps using `clientInfo.name`, which is the agent's own name for itself, normalized
the same way. The name is a short slug, never a path and never a user identifier.

## What can be asked

`sgx usage --by <dimension>` — `tool` (the default), `agent`, `surface`, `session`, `repo`,
`project`. Every dimension returns the same row: calls, errors, findings, tokens returned,
tokens the ledger saved, p50/p95, last seen, and the top tools within that group.

`--agent <name>` filters every view — the summary, `--trace`, `--sessions` — the way
`--tool` and `--surface` already do.

`repo` and `project` are cross-repository, so they need a scope: `sgx usage --by repo --all`,
`--project <p>`, `--workspace <w>`. Each repository answers from its own graph and the rows
merge here, like every other federated command — no query joins across SQLite files, and a
repository that is missing or mid-index costs one row, not the answer. `--by agent` and
`--by tool` federate too, summing the same agent across every repository.

## Shape

```
sgx usage --by agent
agent        calls  err  find   p50   p95    tok  saved  last     tools
claude-code    412    3    28  14ms  92ms  1.2M   340K  2m ago   where show context
codex           87    0     6  11ms  61ms   210K    44K  3h ago   find outline
shell           19    0     1   9ms  38ms    31K     0   1d ago   check index
```
