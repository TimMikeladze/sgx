# Real GitHub, not a mock

`MockProvider` goes away. The provider interface stays and gains one real
implementation over the GitHub GraphQL API, plus the recorded-fixture provider
the tests need. This is the first code in sgx that makes a network call, so the
boundary is drawn explicitly rather than left implicit.

## 1. Transport: GraphQL, one round trip

REST needs four calls per pull request (the PR, its files, its reviews, its
checks). GraphQL needs one query for a page of pull requests *with* their files,
reviews, checks and labels. Measured against `cli/cli`: `cost: 1`, 5,000/hour.

Endpoint is derived from the remote's host: `https://api.github.com/graphql` for
github.com, `https://<host>/api/graphql` for GitHub Enterprise.

Two queries per sync:

1. **every open pull request**, paginated — "what is in flight" must be complete,
   and a stale open PR is exactly the one you forget about;
2. **the most recently updated pull requests across all states**, capped
   (`--limit`, default 100), so merged history fills in without unbounded paging.

Results are merged by number and **upserted**, so repeated syncs accumulate
rather than truncate. Issues follow the same two-pass shape.

`files(first: 100)` is a hard API page. `changedFiles` carries the true count, so
a pull request with more files reports the shortfall instead of quietly analysing
a subset.

## 2. Authentication

Token resolution, first hit wins:

1. `$SGX_GITHUB_TOKEN`
2. `$GITHUB_TOKEN`
3. `$GH_TOKEN`
4. `gh auth token --hostname <host>`

The token is never written to the database, never logged, and never printed —
not even redacted, because a redaction is one bug away from not being one. A
missing token fails with the four places sgx looked, not with a 401 dump.

The `User-Agent` is the literal string `sgx`. No path, repository, user name or
email is ever put in a header: what sgx sends says nothing about who is running it
beyond the token GitHub already knows.

## 3. The network boundary

sgx made no network call before this. Now it makes them only from
`syncGithub`, and only in these cases:

- `sgx github sync` — always.
- Any other `github` read, or the UI's GitHub screen, when the cache is **empty
  or older than 15 minutes**. The output says when it last synced.
- Never during indexing, watching, the post-edit hook, `check`, `context`, or any
  other command. Nothing on the hot path can reach the network.

`--offline` (or `SGX_OFFLINE=1`) suppresses the refresh and answers from cache.
A failed sync leaves the cache intact and says what failed; it never empties the
tables on a transport error.

Rate limits: every response carries `rateLimit { remaining resetAt }`, stored and
printed. `403`/`429` and an exhausted budget fail with the reset time. `5xx`
retries twice with backoff; `401`/`404` do not retry.

## 4. Deep, not adjacent

Fetching pull requests is table stakes. What makes them part of the graph:

- **`sgx check` gains `warn open-pr`**: a file you have changed in your working
  tree is also changed by an open pull request. That is the conflict you find out
  about at merge time today, and the graph already knows it.
- **The file screen lists the pull requests touching that file**, so opening a
  file shows what is in flight on it.
- Pull requests already resolve to symbols, callers, tests, co-change partners,
  suggested reviewers and downstream repositories; that work stays.

## 5. Testing without the network

Tests must not need a token or a network, so `FixtureProvider` stays — reframed.
It is not a mock: it replays **recorded API responses** from
`$SGX_GITHUB_FIXTURE`, else `<root>/.sgx/github.json`, and a fixture on disk wins
over the API. The repository ships one recorded from a real public repository, so
the response→model mapping is tested against real payloads, including the enum
values the API actually returns (`RENAMED` files, `DISMISSED` reviews,
`SKIPPED` checks, a null `reviewDecision`).

One live test exists and is skipped unless `SGX_GITHUB_LIVE=1` is set.

## 6. Mapping

The stored model stays; the API's wider enums map into it, and the mapping is the
only lossy step:

| API | stored |
| --- | --- |
| `changeType` `ADDED` / `DELETED` / everything else | `added` / `removed` / `modified` |
| review `PENDING`, `DISMISSED` | `COMMENTED` |
| check `SUCCESS` | `success` |
| check `FAILURE`, `TIMED_OUT`, `STARTUP_FAILURE`, `ACTION_REQUIRED` | `failure` |
| check `CANCELLED`, `SKIPPED`, `NEUTRAL`, `STALE` | `neutral` |
| `StatusContext` `state` | the same three buckets |

`ProviderContext` loses the commits, authors and paths it only carried to ground
the mock; a provider now receives the repository reference and nothing else.
