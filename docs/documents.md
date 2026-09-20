# Documents, and SQL

sgx models a repository as symbols that change together. Documents change together
with code too — and they are the things that go stale silently. This is the design
for making that a finding rather than a guess, plus SQL as a first-class language.

## The problem

`sgx find auth` reaches `src/auth/login.ts`. Nothing reaches `docs/auth.md`, which
specifies it. When an agent changes `login`, nothing tells it the document that
describes `login` is now wrong. The graph already knows which files move together;
it does not know which file *governs* which.

## Tier 0 — SQL

SQL is a language, not a document. `@vscode/tree-sitter-wasm` ships no SQL grammar,
so it takes the text-extractor path Lua, Racket and GraphQL already use.

- `CREATE TABLE t (…)` → a `table` symbol; each column definition → a `column` child.
- `CREATE VIEW`/`MATERIALIZED VIEW` → `view`. `CREATE FUNCTION`/`PROCEDURE` → `function`.
- `CREATE TYPE … AS ENUM` → `enum`. `CREATE INDEX x ON t` → an `index` symbol plus a reference to `t`.
- `REFERENCES t`, `ALTER TABLE t`, `FROM t`, `JOIN t` → `reference` refs, resolved by
  the ordinary name rules, so a foreign key becomes an edge at the usual confidence.

Three new `SymbolKind`s: `table`, `view`, `column`. `index` reuses `key`.

## Tier 1 — Front matter and document identity

A document declares itself. `---` front matter at the top of a Markdown file is
parsed as YAML and every top-level key becomes a `key` symbol, scalars included, so
`status: draft` is searchable. Four keys are also read into a `doc_meta` row:

| Key | Meaning |
| --- | --- |
| `title` | Display name; becomes the module symbol's doc, so `find` and `context` rank it properly |
| `description` | Appended to the doc |
| `owner` | Who answers for it |
| `status` | `draft`, `current`, `deprecated` — a deprecated document never raises a staleness finding |
| `covers` | One or more globs or paths: **what this document governs** |

Two smaller fixes ship with it, because a document is not only Markdown:

- **YAML scalars are indexed.** The extractor dropped every `key: value` row, so
  `runs-on: ubuntu-latest` and `image: postgres:16` were invisible. Scalars at the
  top two indent levels are now `key` symbols — bounded, so a deep manifest does not
  flood the graph.
- **Markdown gets a real `moduleDoc`**: front-matter `title`/`description`, else the
  first paragraph. Previously every Markdown module symbol had an empty doc.

## Tier 2 — The `documents` edge

A new edge kind, `documents`, from a document's module symbol to what it governs.
Three sources, three confidences, mirroring the resolver's existing ladder:

| Source | Confidence |
| --- | --- |
| Front-matter `covers:` glob that matches the file | 1.0 |
| A Markdown link that resolves to a repository file (`[login](src/auth/login.ts)`), optionally `#symbol` | 0.9 |
| A fenced block whose info string names a repository path (` ```ts src/auth/login.ts `) | 0.7 |

A link is resolved relative to the document and, failing that, from the repository
root — which is how a fenced block's info string is conventionally written.

Deliberately **not** a source: a path or symbol name mentioned in prose or inline
code. Prose→code inference is noisy, and the whole value here is a finding people
trust. `covers:` is the answer for anything a link cannot express.

Edges are rebuilt by `refreshDocumentEdges`, the same shape as `refreshTestEdges`:
incremental when a document or a covered file changes, whole-repository on `--force`.

## Tier 3 — `stale-doc`

The payoff, in `check`, alongside `signature-changed` and `open-pr`:

```text
warn stale-doc docs/auth.md documents src/auth/login.ts, which you changed; the document is 4 commits behind it
```

- **`--diff` / the post-edit hook.** You changed a covered file; the document
  covering it is *not* in your change set. The commit count comes from `commit_files`
  — how many commits have touched the code file since the document last moved.
- **`--all`.** Every `documents` edge where the document's last commit predates the
  covered file's, repository-wide.
- Never fires for `status: deprecated`, and never for a document you are also editing.
- It reads only tables already in the graph, so it costs the hook nothing.

## Surfaces

- `sgx docs [<target>]` — every document and what it covers; with a target, what
  documents it. `--stale` lists only what is behind.
- MCP tool `docs`, same two modes.
- `sgx impact` gains a `documented by` section, so a blast radius includes the prose.
- The `/api/symbol/:handle` and `/api/file` responses carry `documents`.

## What this is not

Document coverage is a claim the repository makes about itself, not a measurement.
A `covers:` glob can be wrong, a link can point at the wrong file, and a document
can be current while its git timestamp is old. The finding says what it saw — which
document, which file, how many commits — and lets the reader judge.
