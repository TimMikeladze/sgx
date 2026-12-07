# Spec: make sgx save agents turns

Built from [handoff-agent-speed.md](handoff-agent-speed.md). Goal: with sgx wired in, Claude Code and
Codex finish everyday tasks in fewer model turns and input tokens than without it, at the same pass
rate. Results go in [agents.md](agents.md); the harness is described in
[agent-benchmark.md](agent-benchmark.md). The next step, context added with the prompt so a question
needs no tool call, is [prompt-context.md](prompt-context.md).

## What the baseline showed (2026-12-05, before any change here)

`--suite concept`: five tasks whose prompt describes behaviour in words the code doesn't use, four on
this repository at `85476c7` and one on Vite at `c126c33`. Both arms pass 15 of 15 on both agents.
Rows: [benchmarks/2026-12-05-concept-baseline.jsonl](benchmarks/2026-12-05-concept-baseline.jsonl).

- Claude called an sgx tool in 2 of 15 sgx runs, both on the edit task, each after a `ToolSearch`
  call: Claude Code defers MCP tools, so any sgx tool costs one extra turn before it can help.
- Agents search with regex alternations of guessed words: `seen|delivered|already (been )?(given|shown)`,
  `(?i)(max|cap|limit)\w*note`. A `PreToolUse` hook on that search sees the guesses, not the question.
- sgx's fixed cost on Claude is about 860 input tokens on the first turn (8,184 against 9,042), paid
  again on every turn.
- Codex `turns` counted final messages (always about 2). It now counts model steps: tool calls plus
  the final message.

## Retrieval: what was measured

16 concept questions about this repository with a known answer symbol, scored as the rank of the
first right symbol (MRR over the top 10). `ask`'s current code search: MRR 0.15. FTS5 with the
`porter` tokenizer over split identifier names, doc comment and the first body lines, words ORed:
0.40. Dense vectors alone (quantized ONNX, mean or CLS pooling as the model expects):

| Model | Download | Embed per symbol | MRR alone | MRR fused with FTS |
|---|---|---|---|---|
| Xenova/all-MiniLM-L6-v2 | 23 MB | 5.1 ms | 0.26 | 0.34 |
| Snowflake/snowflake-arctic-embed-xs | 23 MB | 5.1 ms | 0.34 | 0.37 |
| Xenova/bge-small-en-v1.5 | 33 MB | 10 ms | 0.32 | 0.35 |
| Snowflake/snowflake-arctic-embed-s | 33 MB | 9.3 ms | 0.34 | 0.23 |

Cross-encoder rerankers over the fused top 40: `ms-marco-MiniLM-L-6-v2` 0.39 at 450 ms per query,
`mxbai-rerank-xsmall-v1` 0.44 at 1.4 s and 91 MB. Too slow for a hook, not worth the size for a tool.

The keyword index is the lever; vectors are a small addition at best. Both are built.

`scripts/find-eval.ts` scores what shipped: `find`'s full ranking (exact names, then fusion) on 22
questions about this repository at `85476c7` (the concept prompts, the grep patterns agents wrote for
them, and earlier questions) and 7 about Vite. MRR, rank of the first right symbol:

| Repository | Keywords only | Vectors ×0.3 | Vectors ×0.6 | Vectors ×1 |
|---|---|---|---|---|
| sgx (22 questions) | 0.495 | 0.493 | 0.434 | 0.430 |
| Vite (7 questions) | 0.419 | 0.583 | 0.607 | 0.679 |

Vectors don't help on this repository, whose doc comments already use the words people ask with, and
help a lot on Vite, whose names are terse. 0.3 keeps sgx where it was and takes most of Vite's gain.
Tried and dropped: dropping query words that appear in more than 12% of rows (lower on both), and
one search row per upper-case module constant with the docs of the functions using it (sgx MRR 0.448
to 0.485 depending on its weight, and it still didn't put `MAX_TOUCH` in the top five for the cap
question).

## Runtime

`@huggingface/transformers` 4.3 runs under Bun 1.4.5 but installs 471 MB (it pulls `sharp` and both
ONNX runtimes). sgx uses the two pieces it needs: `@huggingface/tokenizers` (0.6 MB, pure JS) and
`onnxruntime-node` 1.30 (native, CPU; 287 MB on disk because the package ships every platform's
library). Both are `optionalDependencies`, imported lazily. When either is missing, or in the compiled
binary, sgx searches with keywords only and says so in `sgx index`.

`onnxruntime-web` (WASM, 14 MB) also works under Bun and returns the same vectors, 4.6x slower
(2.8 ms against 0.6 ms per short text). Not used.

Model: `Snowflake/snowflake-arctic-embed-xs` (Apache-2.0, 384 dimensions, 23 MB quantized). Fetched
once from Hugging Face on the first `sgx index` that embeds, into `$XDG_CACHE_HOME/sgx/models`
(default `~/.cache/sgx/models`); after that sgx works offline. No API key, no service.

## Pieces

**Search index** (`src/search/`). `search_docs` + `search_fts` (FTS5, porter): one row per symbol
(split name, qualname, path words, kind, doc, signature, body lines) and one per file (path words and
its leading comment). `search_files` records the file hash each file's rows were built from;
after every index pass, rows are rebuilt only for files whose hash changed. Unchanged files stay a
stat in the indexer and a hash comparison here.

**Vectors.** `vectors.db` in the common git directory: one float32 blob per distinct text, keyed
by model and the hash of the text embedded, shared by every worktree of the repository
(docs/v2/shared-vectors.md). Built by `sgx index` and by the MCP server in the background after
each index pass. A `find` call embeds at most 100 changed symbols itself (`sgx find` 200); a hook
never loads the model. Brute-force cosine; this repository has 1,600
rows, Vite about 15,000.

**Ranking.** Exact name matches first; then weighted reciprocal rank fusion of the FTS list and the
vector list. Test files and Markdown rank after code.

**`find`** (MCP tool and `sgx find`). A question or a name in; the top five symbols out, each with
`path:line-end`, signature, the body lines around the words that matched, callers count, notes
anchored to it, and the value of module constants the excerpt uses. Sized so the agent can answer
without a `Read`.

**Hook.** `PreToolUse` on `Grep`, and on `Bash` when the command is `rg`, `grep` or `git grep`:
the pattern's words go through the same keyword search (no model load: a hook must answer in tens of
milliseconds), and the top three hits are added as context, once per set of words and at most four times a session.
It adds nothing for a single word, a pattern naming a symbol the index has, or a grep reading a pipe.
The call itself is never denied, rewritten or delayed.

**Overhead.** Every tool always-loaded with a one-line description, and only the tools that pay for
themselves offered: `find` and `review`, plus `ask` and `note` when the repository keeps notes, and
no `find` for Codex. Hosts without sgx hooks (opencode) are told to call `brief` and `graph`, so
they get all six. The client is known at initialize; the server narrows its tools then. The instructions are one sentence naming `find` (and `ask` with notes). The
session brief stays empty when there is nothing to say.

## Codex hooks

A canary hook on Codex 0.174 (`codex exec`, isolated `CODEX_HOME`): `PreToolUse` and `PostToolUse` on
`Bash` both run, and their `additionalContext` reaches the model. Asked to quote any hook message it
answered NONE, but told through the hook to end its reply with a word, it did, for both events. So the
grep hook works on Codex as on Claude; `.sgx/v2/shown.json` in the benchmark copies has a `find:`
entry per search it answered.

## Results

All runs 2026-12-05, Claude Code 2.1.337 (`sonnet`) and Codex CLI 0.174 (`gpt-6.2-sol`, `medium`),
three runs per task. Rows: [benchmarks/2026-12-05-concept.jsonl](benchmarks/2026-12-05-concept.jsonl)
and [benchmarks/2026-12-05-daily-find.jsonl](benchmarks/2026-12-05-daily-find.jsonl); the tables are in
[agents.md](agents.md).

- Concept, Claude: 3.93 turns against 4.73, 41,688 input tokens against 56,934 (27% fewer), 14.6 s
  against 15.3 s, 15 of 15 both. Claude called `find` in every run, as its first or second step.
- Concept, Codex: a tie. 7.73 turns against 8.07, 195,874 tokens against 195,969, 26.9 s against
  25.1 s. sgx wins seen and lock and loses cap and week.
- Daily, Claude: 34,106 tokens against 36,875 and 14.2 s against 15.7 s; 4.0 turns against 3.92.
- Daily, Codex: 8% more tokens than plain run the same hour (227,478 against 209,819), 3% more than
  plain pooled with the morning run, and 4 s slower. Not within the 5% target.

n=3 per task is small. Codex moved by up to 1.3 turns per task between two runs of the same
configuration (seen: 4.0, then 6.3), and before any change here Codex sgx came out at 6.93 turns
against 7.93 plain. A Codex difference under about one turn or 10% of tokens isn't a result.

What changed the numbers, in the order it was tried:

| Configuration | Claude concept turns, tokens | Codex concept turns, tokens |
|---|---|---|
| before (5 deferred tools) | 5.13, 58,119 | 6.93, 167,508 |
| `find` and the hook, tools always-loaded, "review before you finish" | 4.07, 45,538 | 9.27, 208,152 |
| same, "after editing code, review" | | 8.27, 206,784 |
| Codex without `find` (hook only) | | 7.80, 188,580; rerun 8.00, 198,397 |
| no review nudge, hook skips known names and piped greps (shipped) | 3.93, 41,688 | 7.73, 195,874 |

- Always-loaded tools are what made Claude use sgx at all: 2 of 15 runs called a tool before, through
  `ToolSearch`, and 15 of 15 after.
- Codex called `find` and then checked its answer with `rg` and `sed` anyway, so `find` was a step
  that saved none. Codex now gets no `find`: the server drops it when the MCP client is Codex, unless
  `mcpTools` asks for it. The hook brings the same matches on the `rg` call Codex makes regardless.
- Naming `review` in the instructions made both agents call it after every edit, a turn each: the
  daily rename cost Claude 58,341 tokens against 27,314. It is offered but no longer recommended.
- The hook fired on `\bopenGraph\b` and `touchBrief|TouchBrief`, names grep finds alone. It now stays
  quiet when the pattern names a symbol the index has, and on a grep that filters a pipe.

## Overhead

First-turn input tokens of `claude -p "Reply with the single word OK."` in a repository with
`sgx init --claude` (hooks and `.mcp.json`):

| Wiring | Input tokens | Over plain |
|---|---|---|
| plain | 7,947 | |
| before: five deferred tools (another session, plain 8,184) | 9,042 | +858 |
| `find`, `review` (no notes; the default) | 8,281 | +334 |
| `find`, `review`, `ask`, `note` (with notes; the default) | 8,621 | +674 |
| all six | 8,900 | +953 |

A session brief is empty in a repository without notes, as before.

The grep hook's context: 333 characters per Claude concept run on average and 206 per daily run,
since `find` usually answers before the agent greps. Each answer is 700 to 1,300 characters, at most
four per session. Its search takes 1 to 2 ms on this repository and 3 to 13 ms on Vite; the hook
process, mostly Bun's start, takes 130 to 160 ms, the same as a hook that adds nothing.
