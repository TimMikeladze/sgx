# Workspaces, projects, repositories — and deep git/GitHub

sgx v0.1 indexes **one** repository into `<root>/.sgx/graph.db`. The spec's
"Not in v0.1" list ends with *multi-repo graphs*. This design lifts that limit
and, on top of it, turns the shallow git mining (churn + co-change) into a
full local history model with a GitHub layer behind a provider interface —
mocked now, swappable for the real API later.

## 1. The shape

```
workspace  acme                        a person's or team's whole world
└── project  platform                  one product
    ├── repo  acme/api      ~/w/api    one git checkout, one graph.db
    └── repo  acme/web      ~/w/web
```

Three levels, each strictly containing the next. A repo belongs to exactly one
project, a project to exactly one workspace.

**Every repository keeps its own `.sgx/graph.db`.** Nothing about indexing,
watching, resolution or the ledger changes. A repo stays self-sufficient and
usable with no registry at all — the single-repo CLI of v0.1 is byte-for-byte
the same when no scope flag is given. Multi-repo is a *layer above* the graphs,
never a rewrite of them.

### Registry

One small SQLite database outside the repos: `$SGX_HOME/registry.db`, where
`SGX_HOME` defaults to `~/.sgx`. It holds only structure and cross-repo links —
never symbols. If it is deleted, every repo still works alone.

```
workspaces(id, slug UNIQUE, name, created_ts)
projects(id, workspace_id, slug, name, created_ts)            UNIQUE(workspace_id, slug)
repos(id, project_id, slug, name, root UNIQUE, remote, default_branch, added_ts)
repo_packages(repo_id, name, path)        package names a repo publishes
links(from_repo, to_repo, package, from_path, imported, count) cross-repo imports
meta(key, value)                          active workspace, schema version
```

Why a separate database and not a table in each repo: the registry is written
by `sgx repo add` while every graph is possibly being written by a watcher, and
a repo that is removed from disk must not take the workspace with it.

### Scope resolution

One resolver in front of every command:

| flag | scope |
| --- | --- |
| *(none)* | the repo containing the cwd — registered or not |
| `--repo <slug\|path>` | that one repo |
| `--project <slug>` | every repo in the project |
| `--workspace <slug>` | every repo in the workspace |
| `--all` | every repo in the active workspace |

A scope is a list of `RepoHandle`s; graphs open lazily and close together. A
single-repo scope takes exactly the code path v0.1 took.

### Federation

Federated queries merge per-repo results; they never join across SQLite files.

- **find** — run per repo, tag each hit with its repo, merge by score, cap.
- **stats** — per-repo rows plus totals.
- **hotspots** — per repo, merged by score.
- **changes** — per repo, merged by timestamp.
- **impact** — the local blast radius, *plus* the cross-repo consumers from
  `links`: any repo importing the package that exports the changed symbol, with
  the importing files listed. This is the reason multi-repo exists.
- **context** — the budget is split across repos in proportion to each repo's
  best seed score, minimum 15% to the primary repo; each repo packs its own
  slice; the blocks concatenate under one header.

### Cross-repo links

After each index, a repo reports the package names it publishes (the `packages`
table, which the flavor pass already fills) to the registry. A link is written
when repo A has an `imports` row whose `source` equals, or is a subpath of, a
package name published by repo B. Confidence is not modelled: a package-name
match is exact or it is not a link.

## 2. Deep git (migration 6)

One `git log` pass per repo, `--numstat`, HEAD-move triggered, replaces the
existing `--name-only` pass and derives everything from it:

```
commits(sha PK, parents, author_name, author_email, author_ts, committer_email,
        commit_ts, subject, body, insertions, deletions, files, merge)
commit_files(sha, path, status, insertions, deletions)
authors(email PK, name, commits, first_ts, last_ts, insertions, deletions)
branches(name PK, sha, upstream, ahead, behind, is_head, ts)
tags(name PK, sha, ts)
remotes(name PK, url, host, owner, repo)
file_owners(path, email, commits, insertions, deletions)
```

Churn and co-change keep exactly their current definitions and are computed in
the same pass; merge commits are excluded from both, as before.

Working-tree state is never stored — `git status --porcelain=v2 --branch` is
cheap and always right. `sgx git` prints status, log, authors, branches,
remotes and per-file owners.

## 3. GitHub, mocked (migration 7)

A provider interface with one implementation today:

```ts
interface GitHubProvider {
  readonly kind: "mock" | "api"
  repo(slug: RepoSlug): Promise<GhRepo>
  pulls(slug: RepoSlug): Promise<GhPull[]>
  issues(slug: RepoSlug): Promise<GhIssue[]>
}
```

`MockProvider` is **deterministic and grounded**: it seeds a small PRNG from the
repo slug and builds pull requests out of the repo's *real* recent commits and
*real* file paths, so every mocked PR's changed files exist in the graph and the
blast radius below is real work, not lorem ipsum. A `.sgx/github.json` fixture,
when present, overrides generation entirely — that same file is how the real API
provider will be tested later.

Stored per repo:

```
gh_repo(slug PK, owner, name, url, default_branch, stars, open_issues, synced_ts, provider)
gh_pulls(number PK, title, body, state, draft, author, base, head, created_ts,
         updated_ts, merged_ts, additions, deletions, changed_files, url, review_decision)
gh_pull_files(number, path, status, additions, deletions)
gh_reviews(id PK, number, author, state, submitted_ts, body)
gh_checks(id PK, number, name, status, conclusion, url)
gh_issues(number PK, title, body, state, author, labels, created_ts, updated_ts, url)
```

The integration is deep where it counts: **`sgx github pr <n>`** resolves the
PR's changed paths to symbols in the graph and prints the same blast radius
`sgx impact` gives — callers with confidence, tests to run, co-change partners —
plus the cross-repo consumers from the registry. **`sgx github review <n>`**
runs `check` scoped to the PR's paths. A pull request stops being a list of
diffs and becomes a question the graph can answer.

## 4. UI

- Repo switcher in the shell; every API call carries `?repo=<slug>`; the server
  holds a graph per repo in the scope and opens them on demand.
- `/workspace` — projects, repos, per-repo counts, and the cross-repo
  dependency graph.
- `/git` — branch and status, commit stream, authors, per-file owners.
- `/github` — pulls and issues; a pull opens to its blast radius.

## 5. What this does not do

No network call is made anywhere. The real GitHub provider is not written (the
interface and the fixture path are). Cross-repo resolution is package-name
based, not type-accurate — the same honesty the single-repo resolver has.
