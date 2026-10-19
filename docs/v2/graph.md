# The knowledge graph

One graph joins everything sgx v2 knows: the code (areas, files, symbols), what the team wrote down
(notes, documents, concepts), the history (commits, people, pull requests and their reviews, saved
reviews) and the work (agent sessions). A person explores it on the Graph screen; an agent asks it
with `sgx v2 graph`. Nothing new is stored to build it: every node and edge is read from the index,
git history, GitHub sync, notes, saved reviews and transcripts at query time.

## Nodes

| Kind | Id | From |
|---|---|---|
| area | `area:src/index` | directories (`areaOf`) |
| file | `file:src/index/indexer.ts` | `files` |
| symbol | `sym:src/index/indexer.ts#indexRepo` | `symbols` |
| note | `note:<slug>` | `.sgx/notes/*.md` (decisions, rules, gotchas, concepts, questions) |
| doc | `doc:docs/map.md` | Markdown with `covers:` front matter, and documents with links into code |
| concept | `concept:<name>` | v1 concept judgments, when `sgx enrich` has run |
| commit | `commit:<sha>` | `commits`, `commit_files`, commit hunks mapped onto symbols by recall |
| person | `person:<email>` or `person:agent:claude` | commit authors, `Co-Authored-By` trailers, PR authors and reviewers, agents |
| pr | `pr:<number>` | GitHub sync (`gh_pulls`, `gh_pull_files`, `gh_reviews`, `gh_checks`) |
| review | `review:<slug>` | `.sgx/reviews/*.md`, written by `sgx v2 review --save` or the Review screen |
| session | `session:<id>` | Claude Code and Codex transcripts |

## Edges

Every edge has a relation and a sentence-sized label, so the screen never draws an unexplained line.
Inferred edges say so.

| Relation | Between | Label |
|---|---|---|
| contains | area → file, file → symbol | "defines" |
| calls | symbol → symbol | only edges of confidence 0.9 and up |
| imports | file → file, area → area | with the import count |
| anchored | note → symbol, file or area | the note's anchor, with its freshness |
| covers | doc → file or area; concept → symbol | |
| changed | commit → file (+/- lines), commit → symbol | |
| authored | person → commit; co-authored for trailers | |
| owns | person → file | share of commits |
| changed-in-pr, reviewed, checks | pr → file, person → pr, pr → check result | |
| reviewed-change | review → file and area; review → note it checked | |
| edited, read, ran-tests | session → file | |
| wrote | session → note | when the session edited the note file |
| likely-made | session → commit | inferred: commit time inside the session (up to 15 minutes after its last event) and at least one of its files among the session's edits |
| changes-with | file → file | co-change support from history; historical, not structural |

## Query

`neighbourhood(id)` returns the node, its neighbours grouped by relation (each group capped, with the
hidden count), and the edges among the returned neighbours so the drawing shows structure, for example
which of a file's commits came from which agent session. `search(q)` finds nodes of every kind by name,
path, title, commit message or session intent.

```sh
sgx v2 graph src/index/indexer.ts#indexRepo    # a symbol: callers, callees, tests, commits, people
sgx v2 graph cochangeOf                         # a bare name resolves to the symbol
sgx v2 graph "waiting out the hook budget"      # text: the best match, here commit d47c9e3
sgx v2 graph claude                             # the agent: 117 co-authored commits, its sessions
sgx v2 graph commit:d47c9e3 --json
```

Output from this repository:

```text
$ sgx v2 graph d47c9e3
commit fix(mod): /mindmap answers at once instead of waiting out the hook budget
  d47c9e3 by TimMikeladze with Claude
Files it changed
  mod/src/features/live.ts  (+24 −10)
  mod/tests/mod.test.ts  (+11 −0)
  mod/src/features/mapcommand.ts  (+4 −3)
Areas it touched
  mod  (3 files)
Symbols it changed
  ensureServer  function in live.ts:68
  mapcommand  const in mapcommand.ts:25
Who wrote it
  TimMikeladze  (author)
  Claude (agent)  (co-author)
```

`ask` uses the same search for its "History" part, so "why did the mindmap command wait out the
hook budget" brings back that commit.

## Screen

The focused node sits in the middle. Neighbours are placed by what they are: knowledge above (notes,
documents, concepts), code to the right (area, files, symbols), history to the left (commits, people,
pull requests, reviews), work below (sessions). Each group is labelled with its relation and count.
Selecting a neighbour moves the focus to it and keeps a trail of where you came from. The side panel
shows the node itself: a commit's message and files, a note's body, a session's intent and outcome, a
review's verdict.

## Saved reviews

`sgx v2 review --save --verdict approved|changes|comment --comment "…"` writes the packet to
`.sgx/reviews/<date>-<branch>-<head>.md` with front matter (verdict, reviewer, base, head, branch,
areas, files, notes touched, check counts). It is committed with the change, so the reasoning at merge
time stays next to the code and shows up in the graph for every file it covered.

## Limits

- Commit-to-symbol edges come from recall, which maps commit hunks onto today's symbols; a symbol
  renamed since keeps its old commits only through its file.
- Pull requests appear only after `sgx github sync`. This repository has none, so the pull-request
  path is covered by tests, not by this repository's data.
- Session-to-commit matching is a time-and-files heuristic. Two sessions running in parallel on the
  same files both match the same commit.
- Reviewers are matched to git authors by name; a review saved by someone with no commits shows no
  reviewer node.
