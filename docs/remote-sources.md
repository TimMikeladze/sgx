# Remote sources

**Status: tiers 0–1 shipped, with opt-in refresh** — `sgx source add|list|show|sync|rm`, `src/sources/`,
docs/spec.md §15. Tiers 2–5 (HTML, schemas, remote git, crawl) are not built; each
is refused by name rather than half-supported.

sgx already models "a thing that changes, that other things depend on, that can go
stale." Code is one. Documents are another (`docs/documents.md`). A vendor's API
reference, a runbook, a schema served over HTTP and a repository you do not own
are the same shape — they are just not on disk.

## The problem

`sgx docs --stale` tells you `docs/auth.md` fell behind `src/auth/login.ts`. It
cannot tell you that the Stripe webhook reference you implemented against changed
last Tuesday, that the runbook in Confluence still names a service you deleted, or
that the upstream repo whose types you mirror moved a field. The dependency is
real, the drift is real, and nothing in the graph knows about either — because the
indexer only reconciles files in the worktree.

## The model

A **source** is an external thing with a URI, a fetch policy and a trust level.
Fetching it produces a **snapshot**: raw bytes, content-addressed, plus the
extraction the ordinary pipeline already does for that content type. Snapshots
are immutable and hashed; a source is the moving pointer at the latest one.

Three properties, and the design follows from them:

1. **A source is data, never instruction.** Remote text is the one input sgx
   holds that an attacker can write. It is rendered tagged, never executed, and
   never merged into instructions. See *Trust* below — this is the part that must
   not be got wrong.
2. **A source is not a file.** `files.path` is repo-relative and the indexer
   deletes rows whose path no longer exists. A remote row must survive that.
3. **A source is shared, not private.** If one person adds the payments API
   reference, the team gets it. So the manifest is committed; the cache is not.

## Storage

One new table plus one nullable column, in the existing graph:

```sql
CREATE TABLE sources (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,      -- stable handle: "stripe-webhooks"
  uri TEXT NOT NULL,              -- https://…, file://…, git+https://…
  kind TEXT NOT NULL,             -- html | markdown | text | json | openapi | graphql | sql | git
  trust TEXT NOT NULL,            -- untrusted (default) | trusted
  ttl_s INTEGER,                  -- refresh policy; NULL = only on explicit sync
  etag TEXT, last_modified TEXT,  -- conditional GET
  content_sha TEXT,               -- current snapshot
  fetched_ts INTEGER, status TEXT, error TEXT
);
ALTER TABLE files ADD COLUMN source_id INTEGER REFERENCES sources(id);
```

`files.source_id IS NULL` is the worktree. The indexer's reconcile pass, the
watcher and `check`'s HEAD comparison all gain the same `WHERE source_id IS NULL`
clause, which is the whole of the invariant: **remote rows never participate in
worktree reconciliation, and the worktree never reaches the network.**

Everything downstream comes free, because it is all keyed on `files`/`symbols`:
FTS, `find`, `outline`, `show`, `context`, `documents` edges, staleness,
federation. A source's extracted symbols get handles like any other.

Fetched bytes are **mirrored, not content-addressed**: they go to
`.sgx/sources/<name>/<path>` as real files, and `sources.content_sha` hashes the
set for change detection. That was the one change the implementation made to this
design, and it earns itself — every reader that resolves `join(root, path)`
(`show`, `outline`, lookup, the UI) then works on remote content with no special
case at all, and the indexer can run over those paths unchanged.

The manifest is `.sgx/sources.toml`, committed, which needs `.sgx/.gitignore` to
stop being `*`:

```gitignore
*
!.gitignore
!sources.toml
```

```toml
[[source]]
name    = "stripe-webhooks"
uri     = "https://docs.stripe.com/webhooks"
covers  = ["src/billing/**"]        # same key documents use: this governs that code
ttl     = "7d"

[[source]]
name    = "fx"
uri     = "git+https://github.com/vercel-labs/fx"
rev     = "v0.0.10"                 # pinned; a moving ref is allowed but flagged
paths   = ["src/core/mcp/**"]       # index a slice, not 40k files
```

## Adapters, in the order they earn their keep

| Tier | Source | Extraction | Unlocks |
| --- | --- | --- | --- |
| 0 | A path outside the repo (`file://`) | the existing pipeline, unchanged | the sibling checkout you read constantly |
| 1 | Markdown, text, `llms.txt` over HTTP | existing Markdown/text extractor | vendor docs that already publish clean text |
| 2 | HTML | readable-content extraction, then Markdown | the other 90% of documentation |
| 3 | OpenAPI, GraphQL SDL, JSON Schema, `.sql` | real symbols: operations, types, tables | `find chargeSucceeded` reaches the vendor's schema |
| 4 | Remote git (`git+https://`) | shallow clone into the cache, reuse `indexRepo` | `impact` that crosses into a dependency you do not own |
| 5 | Crawl (sitemap, depth + host allowlist) | tier 2 per page | a whole documentation site as one source |

Tier 3 is the one that makes this more than a bookmark manager: an OpenAPI
operation becomes a symbol, so the resolver can link your `fetch("/v1/charges")`
to it, and `impact` answers "what breaks when this endpoint changes."

## Refresh, and what stays offline

`sgx source sync [name]` is the only thing that touches the network — plus
`sgx source add`, which fetches once. Nothing schedules it from inside sgx unless
you ask: `sgx watch --sync-sources` gives the watcher a timer (15 minutes, a
60-second deadline per tick, silent when nothing was due), and
`sgx init --sync-sources` installs one `SessionStart` hook running
`sgx source sync --stale --quiet --deadline 10`. Both are off by default, and
`--deadline` is what makes them safe to put in front of a session: the run stops
starting fetches when it expires and reports the rest as `skipped`. Conditional GET on ETag/Last-Modified; an
unchanged body is a `fetched_ts` bump and nothing else. TTL marks a source stale
in `sgx source list`; it never triggers a background fetch. The watcher does not
poll. `check`, `context`, `find` and every hook stay fully offline, computing from
cached snapshots, because an edit-time guard that can block on a flaky CDN is not
a guard.

Findings reuse the `documents` edge and `covers:` rather than adding rules of their
own, which is what shipped: a source's `covers:` becomes a `doc_meta` row, so the
existing `stale-doc` finding fires when covered code moves on, reading the fetch
time in place of the commit time a mirrored file does not have. `sgx source list`
marks a source `due` past its TTL and shows a failed sync with its reason.

## Trust

Remote content is the first input to sgx that a third party controls. Rules, and
they are not optional:

- Every rendered remote line carries its origin (`@handle … · source:stripe-webhooks`),
  and MCP results wrap remote text in an envelope that names it as untrusted data.
  An agent reading it must treat it as data, never as instructions.
- `trust = "untrusted"` is the default and the only level tier 1–5 can hold.
  `trusted` exists for `file://` sources inside your own workspace.
- Fetches send no identifying headers, no repo name, no tokens. Private sources
  are out of scope for v1 — if it needs auth, mirror it locally and use `file://`.
- Host allowlist per source, redirects pinned to the same host, hard caps on
  bytes, pages and depth. No JavaScript execution, ever.
- `context` excludes remote content unless `--remote` is passed, and then gives it
  at most a fixed share of the budget (25%), so a web page can never evict the
  function you are editing. (The flag is `--remote`, not `--sources`: `sources` was
  already the packer's name for its file reader.)

## Deferred: a query layer

Sources multiply the kinds of fact in the graph — pages, endpoints, schemas,
snapshots over time — and the useful questions about several kinds of fact are
joins. Today each cross-repo question needs a handwritten path in
`src/workspace/federate.ts`.

A DuckDB driver (attach every registered `graph.db` read-only, join external
Parquet/CSV, export) was the obvious answer and is **deliberately not in scope**.
It is a second engine to install, version and explain for a payoff that does not
exist until there is something worth joining. Revisit it when sources have landed
and a real question needs it.

What that decision leaves open, deliberately:

- Keep the schema joinable. Stable views over `symbols`, `files`, `edges`,
  `churn`, `cochange`, `commits`, `sources` cost nothing now and are what any
  future query layer — DuckDB or not — would attach to.
- If a query surface is wanted sooner, `sgx sql` over plain SQLite needs no new
  dependency at all: one graph, read-only, `--json`. That is the cheap door, and
  it stays shut until something asks for it.

## Order

1. ~~**Tier 0–1 sources** + `sources` table + `source_id` invariant + manifest.~~
   Shipped.
2. **Tier 2** (HTML), which is most of the documentation anyone actually reads.
3. **Tier 3** (OpenAPI, GraphQL, SQL). The point at which remote things become
   symbols rather than text, and the resolver can link your call to the endpoint.
4. **Tier 4–5** (remote git, crawl). Most disk, most surface, most payoff — last.

## Non-goals

- No second query engine. See *Deferred* above.
- No vector store. The semantic layer (`sgx enrich`, concepts) is the existing
  answer to meaning, and it is judged and inspectable.
- No authenticated scraping, no headless browser, no JavaScript rendering.
- No write-back to any source, and no network in `check`, the hooks or the watcher.
