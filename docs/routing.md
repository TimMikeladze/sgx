# Routing: why an agent goes around sgx

A consumer measured five of their own sessions with `sgx improve`: 597 agent tool calls, 178 of
them questions sgx answers, ~81k tokens of context spent on greps, whole-file reads and `sed -n`
slices. The same report named the counter-fact: `where` returned 40% of every token sgx gave that
agent, and `enrich` p95 was 15.8s. Its own conclusion — *fix the latency before the routing: an
agent that waits will grep instead*.

## The ceiling is not 100%

Editing files, running `biome`, `tsc`, `npm test`, driving git: sgx does not do these and should
not. The displaceable fraction is what `improve` already measures — 178 of 597, about 30%. The
number to move is *captured share of the displaceable third*, not total tool calls. Anything that
pushes an agent to route non-code work through sgx makes both worse.

## Why an agent defects

Three causes, in order of how much they cost:

1. **Dead end.** A tool returns an error where an answer existed. `where` on an unenriched
   repository answered `no semantic layer yet — run sgx enrich` and set `isError`. An agent gets
   that once and greps for the rest of the session — and for every session after, because
   `improve` writes the failure into `.sgx/instructions.md` as a standing instruction not to try.
   Three of the eight learned lines in this repository's own guidance block are sgx tools failing.
2. **No answer at all.** "When was this indexed?" had no tool, so the agent ran `ls -la ~/.sgx`.
   "How big are these 17 files?" had no tool, so the agent ran a `wc -l` loop. Each such gap is a
   permanent bash habit, because nothing ever tells the agent the gap closed.
3. **Too slow.** An agent that waits reverts to the tool it can predict. `improve`'s `slow`
   finding already fires above 1.5s p95; nothing downstream acts on it.

Routing instructions do not fix any of the three. They are a tax paid every session that only
works while the tools underneath keep their promise.

## Four rules

1. **No tool errors where another tool has an answer.** Degrade to the weaker answer and label it.
   `where` without a semantic layer falls through to lexical name search and says so; `impact`
   without a target reads the working diff; `outline` on an unknown path lists the near misses.
2. **A question the agent asked with bash twice becomes a tool.** `status` exists because
   `ls -la ~/.sgx` and `wc -l` loops were measured. `improve` already names these; the loop only
   closes when the named gap turns into a tool.
3. **Every tool that takes one target takes many.** One `outline` call for ten files, not ten
   calls — a per-call round trip is what a bash `for` loop is competing with, and it wins.
4. **A description names the habit it replaces.** `show` reads "symbols *and document sections*"
   because an agent holding `@4gv5g` for a Markdown heading still reached for `sed -n '100,135p'`:
   the capability was there and the word "symbol" hid it.

## Auto mode

Rule 1 is not a list of special cases; it is a layer. `src/mcp/recover.ts` sits on the one handler
every tool call passes through, reads the message a failing tool produced, and does the obvious
next thing:

| Failure | What auto mode does |
| --- | --- |
| `no symbol matches 'path#name'` | searches by name and returns the hits |
| `'x' is ambiguous; use a handle:` | returns the candidate list as the answer, not as an error |
| `nothing indexed at 'p'` | returns the closest indexed paths |

Each repair prints one line saying what it did, so the agent sees the redirection rather than being
silently moved. A repair that finds nothing leaves the original error alone: auto mode never
invents an answer. `SGX_AUTO=0` disables the layer.

The telemetry matters as much as the repair. A repaired call is recorded with outcome `recovered`,
not `error`, for one reason: `improve`'s `failing` finding writes a guidance line telling every
future session that a tool keeps failing, and a tool that answered should never earn that line. A
repair that keeps firing gets its own low-severity finding instead — *`show` was repaired 7× by
auto mode* — which names the tool to fix without telling anyone to stop using it.

## What changed

- `where` — lexical fallback instead of an error; `isError` only when nothing matched at all.
- `outline` — `paths` takes a list; an unknown path answers with the closest indexed paths.
- `impact` — no target means the working diff.
- `status` (new) — epoch, when the index was last built, counts, enrich coverage; with `paths`,
  per-file lines, bytes and token cost, which is what the `wc` loops were computing.
- Instructions name markdown sections, `status`, and the no-dead-end promise.
- `where` again — 10 hits by default, and no concept column when there is one concept (52% fewer
  tokens over five real queries).
- `enrich` — judgements stored in batches as they arrive, so an interrupted pass is resumable;
  default concurrency 8 → 16.
- `where` a third time — a weak or empty lexical match is routed through jev once and cached per
  question and vocabulary (CLI and MCP alike, `"route": "off"` to stop it). This is the one query
  path that may reach a model; docs/spec.md §14 states the whole boundary. The model choosing
  "none of these" still falls through to name search, so the no-dead-end rule holds.

## The latency half

`where` was returning 40% of every token sgx gave one agent — ~620 a call over 14 calls. Two causes,
both in the answer's shape rather than its content: a default of 20 hits, of which an agent reads
the first few and pays for all twenty, and a concept column repeating the same word on every row
when the header already names it. The default is now 10, and the column only appears when the hits
came from more than one concept. Measured over five real queries against this repository:
1,486 tokens to 714, a 52% cut, with no hit lost that the old answer would have shown in its first
ten rows.

`enrich` is not on the agent's critical path — it is an offline batch — but it was the reason a
repository could sit unenriched, which is the reason `where` had to learn to answer without it. A
pass held every judgement in memory and wrote them in one transaction at the end, so a pass
interrupted at minute four stored nothing and cost full price. Judgements now reach disk in batches
of 25 as they arrive (`STORE_BATCH`), each batch its own transaction:

- an interrupted pass keeps everything the spinner had already counted, and the next pass only
  sends what was never judged;
- `where` gets better while the pass is still running, rather than at the end of it;
- the spinner counts what is on disk, not what is in flight.

Default concurrency went from 8 to 16, matching the 1,694-symbols-in-21s run `docs/spec.md` §
records; one symbol is one request, so it is the only throughput knob there is, and a 429 costs a
backoff rather than the pass.
