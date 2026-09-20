# A semantic layer over the code graph

sgx's graph is syntactic: names, edges, git, pull requests. An agent asking
"where is auth handled?" gets trigram matches over identifiers, so it misses
`SessionStore`, `validateCredentials` and `IdP` — the code that *is* the answer.
This adds a concept layer, built by a judge model at index time and served from
SQLite at query time.

## 1. The shape of the tool decides the design

Jev returns **typed decisions with calibrated confidence** — `choice` (one of ≤255
options, with probabilities), `score` (a level with a legend) and `noul` (0–1
truth). It cannot generate text and cannot produce an embedding.

So it is used where a *decision* is the bottleneck, never where a sentence or a
vector is. Measured on a real sgx symbol: three questions in one request, 249 ms,
473 input tokens, `auth` at confidence 1.0 and an honest 0.44 on a genuinely
ambiguous risk question. At $42/B input tokens, enriching sgx's 1,747 symbols
costs about four cents.

**No generative model is used anywhere.** The concept vocabulary is derived from
the repository itself (below), so there is nothing to hallucinate and no second
provider to configure.

## 2. Two budgets

- **Index time** — an explicit `sgx enrich` pass, shaped exactly like
  `sgx github sync`: opt-in, resumable, incremental by body hash, writes durable
  rows. It is the only code that reaches the network.
- **Query time** — SQLite only. `find`, `where`, `context` and the MCP tools never
  call a model. `find` is 0.25 ms today and stays that way.

`SGX_OFFLINE=1` and `--offline` block enrichment; recorded responses on disk do
not count as a network call, and are how the tests run.

## 3. The vocabulary comes from the repository

A fixed taxonomy would be wrong for every repository; a generated one needs a
model that can write. Instead the vocabulary is **derived**, deterministically:

1. **Base roles** — 16 universal ones (`auth`, `persistence`, `http-route`,
   `validation`, `serialization`, `config`, `logging`, `resilience`, `cache`,
   `parsing`, `rendering`, `state`, `crypto`, `migration`, `testing`, `build`).
2. **Repository concepts** — top-level and second-level source directories, the
   package names in the manifests, and the detected ecosystem flavors. `src/auth`
   becomes the concept `auth`; `@acme/ui` becomes `ui`; a Next.js flavor becomes
   `nextjs`.

The union, deduplicated and capped at 96, is the `choice` criteria. Both halves
are already in the graph, so the vocabulary is reproducible and reviewable
(`sgx enrich --vocabulary`).

## 4. What is asked, and what is stored

One request per eligible symbol, three questions, answered together:

| question | type | stored |
| --- | --- | --- |
| concept | `choice` over the vocabulary | `symbol_concepts(symbol_id, concept, confidence, rank)` |
| public API surface | `noul` | `symbol_semantics.api` |
| change risk | `score` over trivial/moderate/dangerous | `symbol_semantics.risk`, `risk_confidence` |

One `choice` is enough for the whole ranking: its answer carries a probability
over *every* option, so the top 5 are stored as ranked rows and a query can ask
for everything above a threshold rather than only the argmax. That distribution
is the thing a ranked list of names cannot give. Document and configuration
extractors (`section`, `key`, …) are not judged — a markdown heading is not code,
and answering "where is auth handled" with a spec heading is noise.

Migration 8 adds `concepts`, `symbol_concepts`, `symbol_semantics` and
`enrich_state(body_hash)`, which is what makes re-enrichment incremental: a
symbol whose body has not changed is never sent again.

## 5. What it buys

- **`sgx where "<concept or question>"`** — symbols by concept, with confidence,
  ranked. Answers "where is auth handled?" when no file says "auth". Concept
  matching is lexical, and words in a description are weighted by how many
  descriptions share them, so a specific word ("sessions") routes and a generic
  one ("service") does not. A question that matches nothing says so instead of
  answering — and `--route` spends one model call to map it onto a concept, the
  only query in sgx that ever touches the network, and never by default.
- **`sgx find --concept auth`** — a concept filter on lexical search.
- **Context packing** — the packer's seeds are word matches today. A task whose
  words match a concept now seeds from that concept's symbols too, weighted by
  confidence. This is the highest-leverage integration: seeds determine
  everything downstream.
- **MCP `where`** — the same, for agents, with confidence they can branch on.
- **UI** — concepts on the symbol and file screens, and a `/concepts` screen that
  is the repository's own map of itself.

## 6. Honesty

Confidence is the provider's, and it is reported, never rounded away. Assignments
below 0.35 are stored but not shown by default. A symbol that was never enriched
says so rather than appearing as "no concept". `sgx enrich --stale` lists what has
drifted. Everything degrades to today's behaviour with no key.

## 7. Measuring it

`bun run eval:context` already scores recall against
`test/eval/context-cases.json` with a `--min-recall` gate. Concept cases are added
to it — tasks whose words appear nowhere in the target symbols — and recall is
reported before and after enrichment. The claim to beat is the current packer's,
on the same cases.
