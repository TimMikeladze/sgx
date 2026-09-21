# Testing against fx without spending credits

fx has no offline mode: every `fx ask` is a paid model call through the Vercel AI Gateway. What sgx
needs from fx is narrow, though — how it *runs commands* and what it *writes down* — and neither
depends on the model. So the model is replaced, not fx's behaviour around it.

## Three tiers

| Tier | What runs | Cost | When |
| --- | --- | --- | --- |
| 1. Fake fx (`test/fake-fx/fx.ts`) | A scripted "model": the steps come from `FAKE_FX_SCRIPT`, and each shell step runs the way fx runs it (`/bin/zsh -i -c`, sourcing the user's startup files) | free | every `bun test` |
| 2. Recorded logs (`test/fixtures/fx/`) | Real fx session logs, captured once and trimmed | free | reader tests (`src/improve/transcripts.test.ts`) |
| 3. Live smoke (`SGX_LIVE_FX=1`) | Real fx on the cheapest model (`FX_MODEL`, default `anthropic/claude-haiku-4.5`), one tool call | ~1¢ | by hand, after an fx upgrade |

## The fake

`fake-fx` answers the four commands jev's fx provider calls (`--version`, `status --json`,
`models --json`, `ask --json`), so the harness can run a whole task through it. `ask` reads
`FAKE_FX_SCRIPT` — `{"steps": [{"shell": "grep -rn x src"}], "final": "…"}` — runs each shell step
through the same shell fx uses, records calls and results, writes a session log in fx's own v2 format
(`~/.fx/sessions/<id>/{session.json,events.jsonl}`) unless `--no-save`, and prints fx's JSON envelope.

What it reproduces, because each broke sgx once:

- **The shell rebuilds PATH.** fx runs commands in `zsh`, which sources `.zshrc`; a PATH reset there
  pushed `.sgx/bin` off the front. Tests give the fake a `HOME` whose `.zshrc` resets PATH.
- **Startup files run commands.** A `.zshrc` that greps `~/.npmrc` must not be denied.
- **The log format.** fx 0.0.10 moved to `session.json` + v2 `events.jsonl` (`tool_call` /
  `tool_result` events, the shell tool named `shell`). The fake writes that format; tier 3 is how a
  future change is noticed.

## When fx changes

Run tier 3 (`SGX_LIVE_FX=1 bun test src/claude/fx-live.test.ts`). If it fails, copy the new session
log into `test/fixtures/fx/`, fix the reader, and update the fake's log writer to match.
