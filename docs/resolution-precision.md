# Resolution precision: killing the name-fallback false positives

Status: implementing. Owner: resolver (`src/index/resolve.ts`). Extends spec §3 rules 3–4.

## The problem

Rules 3 (unique name, 0.5) and 4 (ambiguous name, 0.2) match a ref's name against
*every symbol in the repo*, with no gate on language, file kind, or receiver. On this
repo that produces edges that are not merely low-confidence — they are impossible:

| ref site | resolved to | conf | why it is junk |
| --- | --- | --- | --- |
| `items.push(...)` in `src/parse/extract/graphql.ts` | `on.push` in `.github/workflows/ci.yml` | 0.2 | a GitHub Actions YAML key is not callable |
| `/\s|,/.test(c)` in the same file | `checks.test` in `.ship/ship.json` | 0.5 | a JSON config field is not callable |
| a local named `body` in `src/parse/extract/sql.ts` | the `body` selector in `src/ui/web/styles.css` | 0.5 | a CSS selector is not a TS value |
| `stack.pop()` in `graphql.ts` | `MaxHeap.pop` in `src/context/pack.ts` | 0.5 | `stack` is a local `string[]` |
| `t.start` in `graphql.ts` | `McpSession.start` in `src/mcp/session.ts` | 0.5 | unrelated; this is the edge that drags the GraphQL extractor into `impact @144c5` |

Measured on this repo at epoch 141: **~380** `calls`/`references` edges land in `yaml`,
`json`, `css` or `markdown` files. Every one of them is wrong. They inflate `impact`
caller counts and put unrelated files in front of the agent.

The cost is not the wasted tokens. It is that a caller list you cannot trust is a caller
list you have to re-verify by hand, which is the thing sgx exists to avoid.

## What must keep working

The fallback is load-bearing and the existing tests pin it. Any fix must preserve:

- `x.render()` where `x: { render(): number }` → `A.render` / `B.render` at 0.2.
  The receiver is a structural parameter; there is no binding to follow, and matching
  on the method name is the whole point of rule 4.
- `store.set(session)` → `SessionStore.set` at 0.5, where `store` is imported.
- `make_person(n).greet()` → `Person.greet`, `greeter.New().Greet()` → `Greeter.Greet`.
- A bare name that is globally unique still links at 0.5 (`later()` → `fresh`).

So "drop rules 3–4 for member refs" is not available. The cut has to be sharper.

## The fix

### 0. An unnameable receiver is still a receiver

The extractors recorded `member_of = null` both for a genuinely bare call (`pop()`) and for a
member call whose receiver they could not name (`f().pop()`, `xs!.pop()`, `(a ?? b).pop()`),
because `dottedName` returns null for anything that is not an identifier or a dotted chain.
The resolver could then not tell the two apart, and every gate below that keys on "is there a
receiver" would have been blind.

Member refs now record `UNKNOWN_RECEIVER` (`"?"`, exported from `src/parse/types.ts`) when a
receiver exists but cannot be named — in the ecma, python, go and rust extractors. This is
visible in parse output: `calls(main, "main")` for Go's `greeter.New().Greet(...)` is now
`?.Greet` rather than `Greet`.

### A. Language gating

A rule 3–4 edge may only link two files in the same language, or in the same *code* resolver
family (`ecma` covers typescript/tsx/javascript). Languages whose resolver family is `relative`
— json, yaml, markdown, html, css, sql, graphql, racket — require an exact language match,
because that family is a grab-bag of unrelated data formats rather than a real family.

Rules 1 and 2 are untouched: an *import* of a `.json` or `.css` file is a real edge and still
resolves at 1.0, and `styles.css` → `:root.--bg` stays.

### B. Receiver-file preference

When a member ref's receiver is an import binding that resolves to a file, prefer candidates in
that file. `store.set` matches `SessionStore.set` because `store.ts` is where `store` came from
— the same edge as before, but now for a reason.

### C. Built-in method names on an unknown receiver

Receiver not bound and the method name is a built-in of the file's language → no edge.
`items.push`, `stack.pop`, `re.test` are array/string/regexp built-ins, never user symbols.

The list is per resolver family and holds only names the language runtime itself defines.
`render`, `greet`, `Greet` and `run` are not built-ins and keep resolving.

### E. Locals are not reachable from other files

A candidate declared inside a function body cannot be named by a ref in another file, so rules
3–4 skip it. This is what let a local `const n` in `src/index/stats.ts` absorb references to
every unrelated `n` in the repo. Class and object members stay reachable — only function scopes
hide their contents. Same-file candidates are exempt, since a closure can reach them.

### F. A property read off an unknown receiver is a guess, not a unique match

Rule 3's 0.5 means "this name identifies one thing in the repo". For a property read on a
receiver whose type we do not know, it does not: the name identifies a member of *some* type,
and most receivers are built-in or come from a package the graph does not hold. Those resolve
at 0.2 now. Calls keep rule 3 — that is what the pinned fixtures describe.

### G. A bare identifier cannot name a class member

`cands` was already *preferring* non-dotted candidates for a bare ref, but fell back to dotted
ones when no bare candidate existed. So `{ value: source.slice(start, i), start, end: i }` — a
shorthand read of a local `start`, for which no symbol exists — resolved to `McpSession.start`
and dragged the whole GraphQL extractor into `impact @144c5`. For a bare ref this is now a hard
filter: no non-dotted candidate means no edge.

## Step 2: binding the receiver to its declared type

Gates A–G remove edges that cannot be right. They do nothing for the larger class where the edge
*might* be right and sgx has no way to tell: `b.text(...)` → `Builder.text` is correct,
`Bun.stdin.text()` → `Builder.text` is not, and both scored 0.5.

The discriminator was already in the source and already in the graph - the annotation.
`extractCsharp(b: Builder, ...)` says what `b` is. The resolver simply never read it.

### The `locals` table

Migration 12 adds `locals(file_id, scope_id, name, type_name)`: a name bound to a declared type
within a scope. Populated from function and method parameters, annotated variable declarations
and `new X()` initialisers, in the ecma and python extractors, and replaced with the file like
symbols and refs. Only a single base type name is kept - `baseTypeName` strips generics, arrays,
optionals and nullish unions, and anything it cannot reduce to one name is not recorded. This is
reading annotations, not inferring types: unannotated code records nothing and falls back.

### Rule 2b

Before the name-match rules, a member ref whose receiver has a declared type resolves through
that type, and the outcome depends on what the type turns out to be:

| the receiver's type is | outcome |
| --- | --- |
| in the graph, and has the member | edge at 0.9, same tier as a same-file match |
| in the graph, member not found | fall through - it is probably inherited |
| **not** in the graph (`Response`, `DatabaseSync`) | **no edge**, and no fallback |

That last row is the one that pays. `graph.db.query(...)` used to become `ApiProvider.query`;
now `graph` is a `Graph`, whose `.db` is external, so nothing is claimed.

### Gate H: globals and dotted receivers

`JSON.parse`, `Bun.file(...)`, `Object.keys` - a receiver rooted at a language global that
nothing in the file redefines owns its own members. And a dotted receiver (`a.b.c()`) whose root
has a declared type belongs to whatever that type exposes, never to an unrelated repo symbol of
the same name.

## Not doing

- **Type inference.** Rule 2b reads annotations that are already written. Inferring the type of
  `const x = makeThing()` is a type-checker's job, and that receiver stays a guess at 0.2.
- **Contextual types.** `const h: Handlers = { k: (b, n) => b.text(n) }` - the arrow's parameters
  get their types from `Handlers`, not from an annotation, so `b` there is still unbound. Reaching
  it means resolving a type's call signatures; out of scope.
- **A generic-word denylist** (`start`, `value`, `kind`, `name`). It would silently drop real user
  methods with ordinary names, and the failure would be invisible. Built-ins are a fact about the
  language; "too generic" is a guess.

## Result, measured on this repo

Baseline is the 302-file tree at the start of the work; the after column is 308 files, because
other work landed in the repo meanwhile. Ratios are the honest read, not the raw deltas.

| | before | after |
| --- | --- | --- |
| `impact SessionLedger` | 51 callers in 36 files | 29 callers in 24 files |
| …of which in `src/parse/extract/` | 18 | 0 |
| `calls`/`references` into yaml/json/css/markdown | ~380 | 0 |
| 0.5 edges onto a class member ("a guess") | 841 | 180 |
| inbound to `ApiProvider.query` (`graph.db.query`) | 40 | 6 |
| inbound to `ParsePool.parse` (`JSON.parse`) | 30 | 3 |
| rule 1 (import, 1.0) | 4,861 | 5,162 |
| rule 2 + 2b (declared, 0.9) | 3,239 | 3,763 |
| type bindings recorded | — | 1,869 |

The two high-confidence tiers grew while the guessing tiers shrank by roughly three quarters.
That is the shape a precision fix should have: edges did not disappear, they got *reclassified*
from guesses into resolved facts, and the ones that were never real were dropped.

## Verification

1. `bun test` — the resolution and parse suites pass; the pinned confidences in
   `src/index/index.test.ts` are unchanged except where a fixture now asserts `?.greet` /
   `?.Greet`, which is gate 0 being visible.
2. Two regression tests in `src/index/index.test.ts`: one fails without gates A–G, the other
   covers rule 2b, the external-type case, the global case and the dotted-receiver case.
3. Recall spot-check: `indexRepo`, `openGraph` and `impact` keep all their real callers.
