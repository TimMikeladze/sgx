# Spec: edits cost no more with sgx

Follows [prompt-context.md](prompt-context.md). On 2026-12-19 the rename and bugfix daily tasks
were rerun alone (Claude Code 2.1.353 `sonnet`, Codex CLI 0.179 `gpt-6.2-sol` `medium`, three runs
each, event streams kept). Every run passed; the sgx arm cost more on all four rows:

| Agent | Task | Plain tool calls / tokens | sgx tool calls / tokens |
|---|---|---|---|
| Claude | bugfix | 6.3 / 64,957 | 7.7 / 104,387 |
| Claude | rename | 2.7 / 26,147 | 2.0 / 33,261 |
| Codex | bugfix | 11.7 / 231,316 | 17.3 / 322,940 |
| Codex | rename | 5.7 / 79,482 | 6.3 / 115,730 |

## Why, from the event streams

- **Fixed context.** Claude's first turn is 10,527 tokens with sgx against 8,273 plain. Nine MCP tools
  are loaded with the tool list (`anthropic/alwaysLoad`, 4,014 characters of names, descriptions and
  schemas), plus the server instructions (385), the `SessionStart` text (549) and the pack. Every turn
  pays it again.
- **The bugfix pack is noise.** It runs `find` on the whole prompt, and the prompt's quoted example
  (`"Don't retry store.set"`, `don-t-retry-store-set.md`) supplies most of its words: `retry`,
  `store`, `don`, `shouldn`. `slugify` ranks 16th; the pack shows the distill system prompt and the
  Rust module resolver with bodies, about 800 tokens that every later turn carries. The agent greps
  for `slug` as it would without sgx.
- **Instructions buy extra calls on Codex.** "Brief files before editing" and the pack's "Verify
  source before editing" made Codex call `brief` and then `read` on the seven lines the rename pack
  had already listed: two tool calls, which on Codex resend the whole conversation each time. On the
  bugfix Codex followed "start feature investigations with explore" and got 7,216 characters led by
  `src/parse/extract/markdown.ts`, because the word "Markdown" in its query matched a file path, and
  a single path word scores 80 against 40 for the best search hit.
- **Claude's rename retry.** With the pack's list, Claude ran `sed -i '' 's/\btouchBrief\b/…/g'`,
  which BSD sed doesn't support, then retried with perl: one extra turn.

## Changes

- **Quoted values out of the search.** Before `find`, the pack drops double-quoted strings and
  file paths the index doesn't have, unless the quoted text is in the index (a request about where a
  message is printed still searches it). Backticked identifiers stay. Measured offline: `slugify`
  goes from rank 16 to 4 on the bugfix prompt.
- **The rename pack says it is complete**, and gives one portable command for the code files it
  lists (`perl -pi -e 's/\bold\b/new/g' …`), so neither a verifying read nor a second `sed` is needed.
- **No "verify" header.** The pack's header says what it is; the hook already re-indexes the files it
  quotes, so its lines are current.
- **No "brief files before editing"** in the server instructions, and `brief`'s description says the
  edit hook already sends a file's notes. Notes still reach every edit through `PreToolUse`.
- **A change request gets one body**, cut to the lines around its words or a duration it spells out
  (`two days` finds `86_400_000`). The agent reads the file before editing, and Claude Code's Edit
  requires that, so whole bodies only rode along on every later turn. Questions keep two.
- **Contraction stubs are stop words**: `shouldn't` no longer searches for `shouldn`.
- **Explore path matches need two words** when the query has four or more; one path word among many
  is a weak seed, scored below the search hits.

Not changed: the nine tools stay loaded with the tool list, since the question tasks are where they
pay (one turn instead of three). If the edits are still over after the above, trimming `alwaysLoad`
to `find` and `read` is next.

## Measuring

`scripts/context-eval.ts` on the daily copy: the bugfix pack must carry `slugify`, no other pack loses
its answer, the requests with nothing to find stay empty. Then the A/B:

```sh
bun scripts/memory-ab.ts --suite daily --only rename,bugfix --agents claude,codex --arms plain,sgx --repeat 3
```

Target: the sgx arm within 5% of plain on input tokens for both edits, both agents; pass rate
unchanged. Then the full daily suite, to check the question tasks didn't lose what they had.

## Results

Dropping `brief` from the tools, tried with `--mcp-tools`, didn't help: Codex called `graph` in its
place on the rename (98,915 tokens against 100,365), so `brief` stays.

The full daily suite after the changes, 2026-12-19, three runs per task, both arms in one invocation
([benchmarks/2026-12-19-daily.jsonl](benchmarks/2026-12-19-daily.jsonl)). 132 of 132 passed. Claude
spent $2.24.

```sh
bun scripts/memory-ab.ts --suite daily --agents claude,codex --arms plain,sgx --repeat 3 --concurrency 6
```

| Agent | Tasks | Arm | Tool calls | Median turns | Input tokens | Wall time |
|---|---|---|---|---|---|---|
| Claude | question | plain | 3.00 | 4 | 35,577 | 8.6 s |
| Claude | question | sgx | 1.04 | 2 | 23,365 | 6.5 s |
| Claude | edit | plain | 4.89 | 6 | 54,214 | 35.9 s |
| Claude | edit | sgx | 4.22 | 6 | 54,480 | 37.5 s |
| Codex | question | plain | 3.00 | 4 | 61,772 | 10.8 s |
| Codex | question | sgx | 0.79 | 2 | 41,809 | 7.6 s |
| Codex | edit | plain | 11.00 | 12 | 270,536 | 47.7 s |
| Codex | edit | sgx | 9.00 | 10 | 202,882 | 43.3 s |

The edits, tool calls and input tokens per run:

| Task | Claude plain | Claude sgx | Codex plain | Codex sgx |
|---|---|---|---|---|
| bugfix | 5.3 / 54k | 6.3 / 78k | 10.0 / 203k | 11.7 / 257k |
| rename | 3.0 / 26k | 1.0 / 21k | 6.7 / 79k | 5.3 / 99k |
| week | 6.3 / 83k | 5.3 / 64k | 16.3 / 529k | 10.0 / 253k |

- Claude edits are level with plain (54,480 against 54,214), where the sgx arm was 23% to 60% over
  before. Rename went under plain: one tool call, the pack's `perl` command and the type-check.
- Claude's bugfix opened `slugify` with its first call in all three sgx runs. The sgx average is
  over because one run spent 115,940 tokens chasing `src/watch/watch.test.ts`, which times out under
  six concurrent runs; a plain run did the same (73,627). The other two sgx runs used 46,564 and
  72,070.
- Codex edits are 25% under plain, but only `week` carries it. Rename and bugfix are still over:
  Codex reads the lines the pack listed before editing (`read` in place of plain's `rg`) and asks
  `read` for large ranges (`src/v2/v2.test.ts:1-145`, 13,276 characters). Its `explore` now leads with
  `slugify` instead of the Markdown extractor.
- Questions kept their gains on both agents.

What is left: Codex's rename and bugfix, where each extra call resends the whole conversation, and
the fixed tool list (about 1,000 tokens a turn), which is the next thing to cut.

## Status

Done: cause analysis, the changes above, offline eval (16 of 18 packs carry the answer, 15 before),
full daily suite. Left: Codex rename and bugfix; trimming the always-loaded tool list.
