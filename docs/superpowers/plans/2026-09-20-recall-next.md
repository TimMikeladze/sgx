# Plan — recall, next: embeddings, tool output, per-branch trees

Follows `docs/recall.md`. The three things v1 left out, each gated on a measurement, not built on
faith. Order is by how likely each is to pay.

## 0. Measure first (blocks 1–3)

The per-question A/B (docs/token-budget.md, item 1) gains a **recall arm**: 10 prompts pasted or
paraphrased from real sessions in `~/.claude/projects/<slug>` — 5 near-verbatim, 5 paraphrased
("that thing we did with the guard last week"). Record, per prompt: rank of the right session /
commit in `recall`, turns until the agent opens a correct file, tokens.

Decision rule: a v2 piece is built only if the miss it targets shows up in these runs.

- Paraphrase misses (right session not in top 3) → build **1**.
- Hits land on the right session but not the right code (touched list empty or wrong) → build **2**.
- Misses name branch work not yet merged → build **3**.

## 1. Embeddings for paraphrase (likely)

**Problem.** FTS matches words. "the thing that stops agents grepping" never says "guard".

**Approach.** One vector per recall doc, over the same redacted body FTS already stores. Hybrid
score: `0.6 · bm25_norm + 0.4 · cosine`, near-verbatim paste boost unchanged.

- Model: local first — a small ONNX sentence model (all-MiniLM-L6-v2 class, 384 dims) run in-process,
  so nothing leaves the machine and the privacy rule holds. A hosted embedding API only behind
  explicit opt-in (`recall.embeddings: "remote"`), never default.
- Storage: `recall_vec(doc INTEGER PRIMARY KEY, v BLOB)` as float32; brute-force cosine in JS.
  At ~10k docs × 384 dims that is ~15 MB and < 20 ms per query; `sqlite-vec` only if it gets bigger.
- Ingest: embed in the same pass, batched; a cursor column `embedded_epoch` lets an old DB backfill
  lazily (≤ 500 docs per run) instead of stalling a hook.
- Hook budget: UserPromptSubmit must stay < 300 ms, so the hook embeds only the query and reads
  stored vectors; it never embeds docs.

**Risks.** Model download size (~25 MB) on first use → fetch on first `sgx recall`, not in a hook;
no model = FTS only, silently. **Test:** a paraphrase fixture that FTS ranks below 3 and hybrid
ranks first.

## 2. Tool output, selectively (possible)

**Problem.** Some answers live only in output — the numbers from a benchmark run, the error text
a bug hunt found. v1 drops all of it.

**Approach.** Not raw output. Index a **digest** per tool result, only for results that carry
findings:

- Keep: `Bash` results of test/bench/build commands (matched by the guard's command parser) —
  last 40 lines, failures and summary lines (`pass`, `fail`, `error`, numbers with units);
  sgx `hunt` verdicts; `check` findings.
- Drop: file reads, searches, listings, anything the graph can regenerate — that is the bulk and
  it is code, which the index already has.
- Cap: 1,500 chars per result, 8 digests per turn; stored as a child doc (`kind = 'output'`,
  `ref = session:turn:call`) so turns stay prose and can be filtered separately.
- Redaction runs on digests too; outputs carry more secrets than prose (env dumps, curl -v), so
  add `.env`-shaped `KEY=value` line stripping for output only.

**Risks.** Index growth: estimate first from this repo's transcripts (count bytes that would be
kept); abort if > 10% of transcript bytes. **Test:** a turn whose failing-test output names an
error string recall then finds; a `cat` result that is not indexed.

## 3. Per-branch code (unlikely; cheapest form only)

**Problem.** A prompt about unmerged work ("the recall branch") finds the branch doc, but the
symbols on that branch don't exist in the working tree's graph, so links are paths only.

**Not doing:** a full graph per branch — N× index size and re-parse cost for code nobody asked
about.

**Approach if 0 says so.** Symbols from the **branch diff only**: for each unmerged branch, parse
the files changed against the default branch at the branch tip (`git show <tip>:<path>` via
`gitShowMany`, which exists) with the existing parser pool, and store their symbols in
`branch_symbols(branch, path, name, kind, start_line, end_line, body_hash)` — no refs, no
resolution, no FTS of code. Branch docs then link to real symbol names, and `recall` renders
`touched: login (feat/x)`. Re-done when the branch head moves (the cursor already tracks it).

**Risks.** Parse cost per branch head change — bound to 50 changed files per branch, 20 branches.
**Test:** a branch adding a function; recall on the branch returns that function's name.

## Also queued (small, from v1's gaps)

- CLI `sgx where` recall fallback, matching MCP.
- Paste check for Codex (its hooks support SessionStart; check for a prompt event) and for fx /
  opencode through the PATH shim's session start.
- Map commit hunks through `git blame`-style line tracking so old commits link the symbol they
  actually changed, not today's neighbour.
- An fx fixture with assistant text, so fx turn parsing is tested.

## Order

0 → then whichever of 1 / 2 / 3 the runs justify, in that order. Queued items can go any time;
each is under a day.
