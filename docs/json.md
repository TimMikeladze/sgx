# JSON output

Every command takes `--json` and prints one JSON value on stdout: an object or an array, never
JSON lines. Errors go to stderr with a non-zero exit (2 for a usage error, such as a path outside the
repository), and nothing is printed on stdout.

The examples below are the output of the commands against the test fixture
(`test/helpers/json-contract.ts`): the mini repository with five commits, two notes, one Claude
Code session and an uncommitted edit to `src/auth/login.ts`. Arrays are cut to their first two
items and temporary paths are replaced with `/work/app` and `/home/dev`; nothing else is edited.
`bun run json-doc` regenerates them.

## Compatibility

The shapes follow the package version. A minor release can add fields; removing or renaming one,
or changing its type, is a major release and is listed in CHANGELOG.md. `test/json-contract.test.ts`
runs each command below and fails when a field this page shows is missing, so a removal cannot go
out by accident. Read fields you use and ignore the rest.

Timestamps (`ts`, `started`, `ended`, `since`, `lastEdit`) are milliseconds since the epoch. Paths
are repository-relative with forward slashes. `hash` on a symbol is its full body hash; a note anchor
pins its first eight characters.

Not covered here, because they need a model, a network or a token: `distill`, `ask --explain`,
`github sync` and `relay status`. Their `--json` output is the object the text is printed from.

## index

Indexes or refreshes the repository, then reports the index. `epoch` goes up by one each time a refresh changes something. `vectors` reports the embeddings `find` uses: `model`, `embedded` (this run), `current` and `of` (symbols and files with a vector, of all), `ms`. It is null when the embedding runtime or model isn't available, or vectors are off (`SGX_VECTORS=0`, or `"vectors": false` in sgx.json); the examples here run with vectors off.

<!-- json:index -->
```sh
sgx index --json
```

```json
{
  "epoch": 2,
  "files": 23,
  "symbols": 67,
  "vectors": null
}
```
<!-- /json:index -->

## ask

`notes`, `areas`, `symbols`, `history` and `sessions` are the hits for each kind, best first. `words` is the question after stemming and stop words. `via` on a symbol says how it matched (`name`, `text` or `concept`); `freshness` on a note is `current`, `changed` (the code under an anchor changed since the note was written) or `missing` (an anchor no longer resolves). `historyFirst` is true for why, when and who questions.

<!-- json:ask -->
```sh
sgx ask "how does login store sessions" --json
```

```json
{
  "question": "how does login store sessions",
  "words": [
    "login",
    "stor"
  ],
  "notes": [
    {
      "file": ".sgx/notes/sessions-are-stored-once-per-login.md",
      "slug": "sessions-are-stored-once-per-login",
      "kind": "decision",
      "title": "Sessions are stored once per login",
      "status": "accepted",
      "source": "note",
      "excerpt": "A retry once created two sessions for one login.",
      "freshness": "current",
      "score": 1
    }
  ],
  "areas": [],
  "symbols": [
    {
      "kind": "function",
      "qualname": "login",
      "path": "src/auth/login.ts",
      "line": 17,
      "signature": "login(user: User, opts: LoginOpts = {}): Session",
      "via": "text",
      "matched": [
        "login",
        "session"
      ],
      "excerpt": "export function login(user: User, opts: LoginOpts = {}): Session {",
      "excerptLine": 17
    },
    {
      "kind": "method",
      "qualname": "SessionStore.set",
      "path": "src/auth/store.ts",
      "line": 14,
      "signature": "set(session: Session): void",
      "via": "text",
      "matched": [
        "login",
        "store"
      ],
      "excerpt": "set(session: Session): void {",
      "excerptLine": 14
    }
  ],
  "history": [],
  "historyFirst": false,
  "sessions": []
}
```
<!-- /json:ask -->

## find

The symbols and files that best match a question or a name, best first. `key` is the symbol's handle, or `file:<path>` for a file. `via` says how each matched: `name` (the query names it), `words` (keyword search over names, doc comments and body lines) or `meaning` (the embedding model). `excerpt` is the first line and the lines around the best-matching words; `consts` are module constants the excerpt names, with their values (`MAX_TOUCH = 3 (line 25)`). `callers` counts call sites with confidence 0.5 or more. `vectors` is false when the search ran on keywords alone. `focus`, when present, is the window of a long body that matched (a function over 28 lines is also searched by 20-line windows), and `excerpt` is taken from it. `find` embeds up to 200 changed symbols before searching and no more, so an unembedded checkout searches by keywords until `sgx index` runs.

<!-- json:find -->
```sh
sgx find "where is the session saved after login" --limit 2 --json
```

```json
{
  "query": "where is the session saved after login",
  "terms": [
    "session",
    "saved"
  ],
  "hits": [
    {
      "key": "@twtp1",
      "kind": "function",
      "qualname": "login",
      "path": "src/auth/login.ts",
      "line": 17,
      "end": 25,
      "signature": "login(user: User, opts: LoginOpts = {}): Session",
      "doc": "Log a user in and remember the session.",
      "excerpt": [
        {
          "line": 17,
          "text": "export function login(user: User, opts: LoginOpts = {}): Session {"
        },
        {
          "line": 21,
          "text": "  const token = `${formatName(user.name)}-${opts.remember ? \"long\" : \"short\"}`;"
        }
      ],
      "consts": [],
      "callers": 2,
      "notes": [
        {
          "file": ".sgx/notes/sessions-are-stored-once-per-login.md",
          "slug": "sessions-are-stored-once-per-login",
          "kind": "decision",
          "title": "Sessions are stored once per login"
        },
        {
          "file": ".sgx/notes/should-tokens-expire.md",
          "slug": "should-tokens-expire",
          "kind": "question",
          "title": "Should tokens expire?"
        }
      ],
      "match": {
        "line": 17,
        "text": "export function login(user: User, opts: LoginOpts = {}): Session {",
        "terms": [
          "session",
          "login"
        ]
      },
      "via": [
        "words"
      ]
    },
    {
      "key": "@sn2v2",
      "kind": "interface",
      "qualname": "Session",
      "path": "src/auth/types.ts",
      "line": 10,
      "end": 13,
      "signature": "interface Session",
      "doc": "",
      "excerpt": [
        {
          "line": 10,
          "text": "export interface Session {"
        },
        {
          "line": 11,
          "text": "  token: string;"
        }
      ],
      "consts": [],
      "callers": 4,
      "notes": [],
      "via": [
        "words"
      ]
    }
  ],
  "vectors": false
}
```
<!-- /json:find -->

## context

What the `UserPromptSubmit` hook adds for a request (docs/v2/prompt-context.md). `text` is what the agent reads, empty when the index has nothing confident. `sections` names what it holds: `named` (code the request names, with its body and every use; for a rename, its definition line), `rename` (every line `git grep -w` finds with the old name, and whether the new one is used), `matches` (the code that matches, the first two with their bodies), `pointers` (the same as one line each, when the match is weaker or the bodies don't fit), `files` (repository paths the request names) and `history` (commits, for a question about who, when or which commit). `keys` are the symbols shown, which the hook records so a session isn't shown them twice; `paths` are the files the text quotes lines from. `--budget` caps `text` in characters (5000 by default).

<!-- json:context -->
```sh
sgx context "Rename formatName to formatPerson everywhere it's used" --json
```

```json
{
  "text": "sgx code index for this request. Lines are as the files are now.\n## Code the request names\nformatName: function at src/util/format.ts:3-5. Normalise a display name.\n## Where the old name appears (git grep -w, tracked and untracked files)\nformatName: 5 lines in 3 files\n  src/auth/login.ts\n    5  import { formatName } from \"../util/format.ts\";\n    21  const token = `${formatName(user.name)}-${opts.remember ? \"long\" : \"short\"}`;\n  src/ui/Button.tsx\n    1  import { formatName } from \"../util/format.ts\";\n    9  return <button onClick={onClick}>{formatName(label)}</button>;\n  src/util/format.ts\n    3  export function formatName(name: string): string {\nformatPerson: appears nowhere yet\nThis is every line. To rename them in the code files listed: perl -pi -e 's/\\bformatName\\b/formatPerson/g' src/auth/login.ts src/ui/Button.tsx src/util/format.ts",
  "paths": [
    "src/util/format.ts"
  ],
  "keys": [
    "@b0q5q"
  ],
  "sections": [
    "named",
    "rename"
  ]
}
```
<!-- /json:context -->

## brief

One object per path, in argument order. A path that is not in the index still gets an entry, with empty lists. `callers` counts call sites outside the file with an import binding or the same scope behind them; `tests` are test files with such an edge into the file's symbols; `sessions` are the last three agent sessions that edited the file.

A single argument with whitespace in it is a task, not a path: sgx asks the question and briefs the top files the answer names, in the same shape.

<!-- json:brief -->
```sh
sgx brief src/auth/login.ts --json
```

```json
[
  {
    "path": "src/auth/login.ts",
    "area": "src/auth",
    "notes": [
      {
        "file": ".sgx/notes/sessions-are-stored-once-per-login.md",
        "slug": "sessions-are-stored-once-per-login",
        "kind": "decision",
        "title": "Sessions are stored once per login",
        "status": "accepted",
        "body": "A retry once created two sessions for one login.",
        "freshness": "current"
      },
      {
        "file": ".sgx/notes/should-tokens-expire.md",
        "slug": "should-tokens-expire",
        "kind": "question",
        "title": "Should tokens expire?",
        "status": "proposed",
        "body": "",
        "freshness": "current"
      }
    ],
    "owners": [
      {
        "name": "Test Author",
        "commits": 4
      }
    ],
    "callers": {
      "count": 2,
      "files": 2,
      "top": [
        "main src/cli.ts:3",
        "testLogin tests/login.ts:3"
      ]
    },
    "tests": [
      "tests/login.ts"
    ],
    "sessions": [
      {
        "agent": "claude",
        "ended": 1797727885382,
        "intent": "make logout clear only the caller's session"
      }
    ]
  }
]
```
<!-- /json:brief -->

## symbols

Every symbol in the files, or under the directories, given, in file and line order. The `module` row with an empty `qualname` is the file itself. dagr pins anchors with `hash`.

<!-- json:symbols -->
```sh
sgx symbols src/auth/login.ts --json
```

```json
[
  {
    "path": "src/auth/login.ts",
    "qualname": "",
    "kind": "module",
    "line": 1,
    "end": 30,
    "hash": "2hkp6ghc9ta2s",
    "exported": false
  },
  {
    "path": "src/auth/login.ts",
    "qualname": "validate",
    "kind": "function",
    "line": 9,
    "end": 12,
    "hash": "2g7cwl8ehn4f6",
    "exported": true
  }
]
```
<!-- /json:symbols -->

## graph

The node the argument resolved to (`focus`, with `detail` for a symbol, file or commit), its neighbours in `groups` by relation, every node referenced in `nodes` keyed by id, and `links` between them. Node ids are `<kind>:<ref>`: `sym:path#qualname`, `file:path`, `note:slug`, `commit:sha`, `person:email`, `session:id`, `area:key`. An argument that matches nothing exits 1.

<!-- json:graph -->
```sh
sgx graph src/auth/login.ts#login --json
```

```json
{
  "focus": {
    "id": "sym:src/auth/login.ts#login",
    "kind": "symbol",
    "label": "login",
    "sub": "function in login.ts:17"
  },
  "detail": {
    "qualname": "login",
    "kind": "function",
    "path": "src/auth/login.ts",
    "line": 17,
    "end": 25,
    "signature": "login(user: User, opts: LoginOpts = {}): Session",
    "doc": "Log a user in and remember the session.",
    "exported": true,
    "commitsFrom": "file"
  },
  "groups": [
    {
      "key": "file",
      "title": "Defined in",
      "band": "code",
      "ids": [
        "file:src/auth/login.ts"
      ],
      "total": 1,
      "labels": {}
    },
    {
      "key": "callers",
      "title": "Called by",
      "band": "code",
      "ids": [
        "sym:src/cli.ts#main",
        "sym:tests/login.ts#testLogin"
      ],
      "total": 2,
      "labels": {
        "sym:src/cli.ts#main": "src",
        "sym:tests/login.ts#testLogin": "tests"
      }
    }
  ],
  "nodes": {
    "file:src/auth/login.ts": {
      "id": "file:src/auth/login.ts",
      "kind": "file",
      "label": "src/auth/login.ts",
      "sub": "src/auth"
    },
    "sym:src/cli.ts#main": {
      "id": "sym:src/cli.ts#main",
      "kind": "symbol",
      "label": "main",
      "sub": "function in cli.ts:3"
    },
    "sym:tests/login.ts#testLogin": {
      "id": "sym:tests/login.ts#testLogin",
      "kind": "symbol",
      "label": "testLogin",
      "sub": "function in login.ts:3"
    },
    "sym:src/auth/login.ts#validate": {
      "id": "sym:src/auth/login.ts#validate",
      "kind": "symbol",
      "label": "validate",
      "sub": "function in login.ts:9"
    },
    "sym:src/util/format.ts#formatName": {
      "id": "sym:src/util/format.ts#formatName",
      "kind": "symbol",
      "label": "formatName",
      "sub": "function in format.ts:3"
    },
    "file:tests/login.ts": {
      "id": "file:tests/login.ts",
      "kind": "file",
      "label": "tests/login.ts",
      "sub": "tests"
    },
    "note:sessions-are-stored-once-per-login": {
      "id": "note:sessions-are-stored-once-per-login",
      "kind": "note",
      "label": "Sessions are stored once per login",
      "sub": "decision, accepted"
    },
    "note:should-tokens-expire": {
      "id": "note:should-tokens-expire",
      "kind": "note",
      "label": "Should tokens expire?",
      "sub": "question, proposed",
      "tone": "bad"
    },
    "commit:d0ac0ba3d443be631b43bcbb70a5bff80e0ca5f6": {
      "id": "commit:d0ac0ba3d443be631b43bcbb70a5bff80e0ca5f6",
      "kind": "commit",
      "label": "auth tweak 3",
      "sub": "d0ac0ba by Test Author",
      "ts": 1767520800000
    },
    "commit:e49683777c982a042d9c9f08fcb891273638e422": {
      "id": "commit:e49683777c982a042d9c9f08fcb891273638e422",
      "kind": "commit",
      "label": "auth tweak 2",
      "sub": "e496837 by Test Author",
      "ts": 1767434400000
    },
    "commit:e99edba45124a1e6e874c5013bf9b6a191ed3e4f": {
      "id": "commit:e99edba45124a1e6e874c5013bf9b6a191ed3e4f",
      "kind": "commit",
      "label": "auth tweak 1",
      "sub": "e99edba by Test Author",
      "ts": 1767348000000
    },
    "commit:c97ebbd24c68278b550c6fa5ab58bccef4fbbfc0": {
      "id": "commit:c97ebbd24c68278b550c6fa5ab58bccef4fbbfc0",
      "kind": "commit",
      "label": "initial import",
      "sub": "c97ebbd by Test Author",
      "ts": 1767261600000
    },
    "person:author@example.com": {
      "id": "person:author@example.com",
      "kind": "person",
      "label": "Test Author",
      "sub": "author@example.com"
    },
    "session:c0ffee00-0000-4000-8000-000000000000": {
      "id": "session:c0ffee00-0000-4000-8000-000000000000",
      "kind": "session",
      "label": "make logout clear only the caller's session",
      "sub": "claude on main",
      "ts": 1797727885382,
      "tone": "ok"
    }
  },
  "links": [
    {
      "from": "file:tests/login.ts",
      "to": "sym:tests/login.ts#testLogin",
      "rel": "defines"
    },
    {
      "from": "file:src/auth/login.ts",
      "to": "sym:src/auth/login.ts#validate",
      "rel": "defines"
    }
  ]
}
```
<!-- /json:graph -->

## areas

The atlas: the project name and summary, then one object per area with its size, purpose and where it came from, the files to read first (`tour`), owners, activity (`commits90`, `sessions14`, `working` agents), note counts by kind and the most-called symbols (`entry`).

<!-- json:areas -->
```sh
sgx areas --json
```

```json
{
  "project": {
    "name": "sgx.sh",
    "summary": "Fixture repository for sgx's tests. Known facts:"
  },
  "areas": [
    {
      "key": "src/auth",
      "files": 3,
      "lines": 73,
      "purpose": "touch 3 touch 2 touch 1",
      "purposeFrom": "header",
      "tour": [
        {
          "path": "src/auth/login.ts",
          "summary": "touch 3 touch 2 touch 1",
          "importers": 3
        },
        {
          "path": "src/auth/store.ts",
          "summary": "touch 3 touch 2 touch 1",
          "importers": 2
        }
      ],
      "owners": [
        {
          "email": "author@example.com",
          "name": "Test Author",
          "commits": 9
        }
      ],
      "commits90": 0,
      "lastCommit": 1767520800000,
      "sessions14": 1,
      "working": [
        "claude"
      ],
      "notes": {
        "decision": 1,
        "question": 1
      },
      "notesChanged": 0,
      "entry": [
        {
          "qualname": "login",
          "path": "src/auth/login.ts",
          "line": 17,
          "callers": 2
        },
        {
          "qualname": "validate",
          "path": "src/auth/login.ts",
          "line": 9,
          "callers": 1
        }
      ]
    },
    {
      "key": "go",
      "files": 3,
      "lines": 44,
      "purpose": "New returns a Greeter with the default prefix.",
      "purposeFrom": "header",
      "tour": [
        {
          "path": "go/greeter/greeter.go",
          "summary": "New returns a Greeter with the default prefix.",
          "importers": 0
        }
      ],
      "owners": [
        {
          "email": "author@example.com",
          "name": "Test Author",
          "commits": 4
        }
      ],
      "commits90": 0,
      "lastCommit": 1767261600000,
      "sessions14": 0,
      "working": [],
      "notes": {},
      "notesChanged": 0,
      "entry": []
    }
  ],
  "edges": [
    {
      "from": "src",
      "to": "src/auth",
      "count": 6,
      "names": [
        "login",
        "SessionStore"
      ],
      "weak": false
    },
    {
      "from": "src/ui",
      "to": "src/util",
      "count": 1,
      "names": [
        "formatName"
      ],
      "weak": false
    }
  ]
}
```
<!-- /json:areas -->

## gaps

Busy areas with no decision, rule or gotcha: `{ key, purpose, commits90, sessions14 }`. Empty in the fixture, because its one busy area has notes.

<!-- json:gaps -->
```sh
sgx gaps --json
```

```json
[]
```
<!-- /json:gaps -->

## notes

Notes and indexed documents, with `freshness` as in `ask`. `source` is `note` for files in `.sgx/notes/` and `doc` for Markdown documents whose front matter lists the code they cover (docs/documents.md). Anchors without a `qualname` are on a whole file; `hash` is the pinned body hash.

<!-- json:notes -->
```sh
sgx notes --json
```

```json
[
  {
    "slug": "sessions-are-stored-once-per-login",
    "file": ".sgx/notes/sessions-are-stored-once-per-login.md",
    "kind": "decision",
    "title": "Sessions are stored once per login",
    "status": "accepted",
    "anchors": [
      {
        "path": "src/auth/login.ts",
        "qualname": "login",
        "hash": "1ak66d7n"
      }
    ],
    "by": "2026-12-20",
    "created": "2026-12-20",
    "body": "A retry once created two sessions for one login.",
    "source": "note",
    "freshness": "current"
  },
  {
    "slug": "should-tokens-expire",
    "file": ".sgx/notes/should-tokens-expire.md",
    "kind": "question",
    "title": "Should tokens expire?",
    "status": "proposed",
    "anchors": [
      {
        "path": "src/auth/login.ts",
        "qualname": "login",
        "hash": "1ak66d7n"
      }
    ],
    "by": "2026-12-20",
    "created": "2026-12-20",
    "body": "",
    "source": "note",
    "freshness": "current"
  }
]
```
<!-- /json:notes -->

## note

The note as written, and `unknown`: anchors that named a symbol the index does not have, kept unpinned. `accept`, `retire` and `answer` print the updated note in the same shape as `note`.

<!-- json:note -->
```sh
sgx note gotcha "store.clear drops every session" --on src/auth/store.ts --body "logout clears all sessions, not one." --json
```

```json
{
  "note": {
    "kind": "gotcha",
    "title": "store.clear drops every session",
    "status": "proposed",
    "anchors": [
      {
        "path": "src/auth/store.ts"
      }
    ],
    "by": "2026-12-20",
    "created": "2026-12-20",
    "body": "logout clears all sessions, not one.",
    "slug": "store-clear-drops-every-session",
    "file": ".sgx/notes/store-clear-drops-every-session.md",
    "source": "note"
  },
  "unknown": []
}
```
<!-- /json:note -->

## sessions

Agent sessions in this repository, newest first, without their event lists. `state` is `working` when the transcript changed in the last five minutes. On a test command, `passed`, `failed` and `total` are there when the runner printed a summary sgx reads (bun, jest, vitest, pytest, cargo); `ok` is false for a run of zero tests.

<!-- json:sessions -->
```sh
sgx sessions --json
```

```json
[
  {
    "id": "c0ffee00-0000-4000-8000-000000000000",
    "agent": "claude",
    "file": "/home/dev/.claude/projects/-work-app/c0ffee00-0000-4000-8000-000000000000.jsonl",
    "cwd": "/work/app",
    "worktree": "",
    "branch": "main",
    "started": 1797727835382,
    "ended": 1797727885382,
    "intent": "make logout clear only the caller's session",
    "prompts": 1,
    "edited": [
      {
        "path": "src/auth/login.ts",
        "ts": 1797727855382,
        "count": 1
      }
    ],
    "reads": 1,
    "read": [
      {
        "path": "src/auth/store.ts",
        "count": 1
      }
    ],
    "commands": [
      {
        "ts": 1797727865382,
        "cmd": "bun test tests",
        "ok": true,
        "kind": "test",
        "scope": [],
        "passed": 4,
        "failed": 0,
        "total": 4
      }
    ],
    "outcome": "logout now takes the token and clears that session only.",
    "subagents": 0,
    "state": "working"
  }
]
```
<!-- /json:sessions -->

## handoff

The session `sgx handoff` writes as Markdown. Without an id it picks the newest finished session with edits. `testedAfterLastEdit` is null when no code file was edited. `known` are notes on the edited files, `written` the ones the session wrote.

<!-- json:handoff -->
```sh
sgx handoff c0ffee00 --json
```

```json
{
  "session": {
    "id": "c0ffee00-0000-4000-8000-000000000000",
    "agent": "claude",
    "branch": "main",
    "worktree": "",
    "state": "working",
    "started": 1797727835382,
    "ended": 1797727885382,
    "intent": "make logout clear only the caller's session"
  },
  "asked": [
    "make logout clear only the caller's session"
  ],
  "edited": [
    {
      "path": "src/auth/login.ts",
      "count": 1,
      "ts": 1797727855382
    }
  ],
  "areas": [
    "src/auth"
  ],
  "symbols": [
    "validate",
    "login"
  ],
  "checks": [
    {
      "cmd": "bun test tests",
      "kind": "test",
      "ok": true,
      "ts": 1797727865382,
      "passed": 4,
      "failed": 0,
      "total": 4
    }
  ],
  "testedAfterLastEdit": true,
  "known": [
    {
      "slug": "sessions-are-stored-once-per-login",
      "kind": "decision",
      "title": "Sessions are stored once per login",
      "status": "accepted",
      "changed": false
    },
    {
      "slug": "should-tokens-expire",
      "kind": "question",
      "title": "Should tokens expire?",
      "status": "proposed",
      "changed": false
    }
  ],
  "written": [],
  "outcome": "logout now takes the token and clears that session only.",
  "questions": [
    {
      "slug": "should-tokens-expire",
      "title": "Should tokens expire?"
    }
  ]
}
```
<!-- /json:handoff -->

## digest

What happened in the last `days` days. `areas` counts each commit once per area it touched and is limited to the six busiest; `stale` are accepted notes whose code changed.

<!-- json:digest -->
```sh
sgx digest --days 3650 --json
```

```json
{
  "days": 3650,
  "since": 1482371436058,
  "sessions": [
    {
      "agent": "claude",
      "count": 1,
      "working": 1,
      "edited": 1
    }
  ],
  "commits": {
    "total": 6,
    "agent": 0,
    "authors": [
      "Test Author"
    ]
  },
  "areas": [
    {
      "key": "src/auth",
      "commits": 4,
      "sessions": 1
    },
    {
      "key": "src/util",
      "commits": 2,
      "sessions": 0
    }
  ],
  "notesAdded": [
    {
      "kind": "decision",
      "title": "Sessions are stored once per login",
      "status": "accepted",
      "slug": "sessions-are-stored-once-per-login"
    },
    {
      "kind": "question",
      "title": "Should tokens expire?",
      "status": "proposed",
      "slug": "should-tokens-expire"
    }
  ],
  "questions": [
    {
      "title": "Should tokens expire?",
      "slug": "should-tokens-expire"
    }
  ],
  "stale": [],
  "reviews": []
}
```
<!-- /json:digest -->

## review

The change, committed and not, against its base: the merge-base with `--base`, else with the first of `origin/HEAD`, `main`, `master` that differs from HEAD, else HEAD. `symbols` are the changed symbols (at most 1000) with callers outside their file and the tests that reach them; `tests` says for each such test whether a session ran it after the last edit; `governing` are notes anchored to changed code; `proposed` are notes the change adds; `missing` lists what the packet thinks is not done. `--save --verdict` prints the saved review instead: `slug`, `file`, `title`, `verdict`, `by`, `created`, `base`, `head`, `branch`, `areas`, `files`, `notes`, `sessions`, `checks` (`passed`, `failed`, `notRun`), `comment` and `body`.

<!-- json:review -->
```sh
sgx review --base HEAD --json
```

```json
{
  "base": {
    "ref": "4bd1167c557bcb92e4c340153b9d6153079b006a",
    "label": "HEAD (merge-base 4bd1167)",
    "branch": "main"
  },
  "files": [
    {
      "path": ".sgx/notes/store-clear-drops-every-session.md",
      "status": "added",
      "area": ".sgx"
    },
    {
      "path": "src/auth/login.ts",
      "status": "modified",
      "area": "src/auth"
    }
  ],
  "areas": [
    {
      "key": "src/auth",
      "files": 1,
      "symbols": 1
    }
  ],
  "symbols": [
    {
      "qualname": "logout",
      "kind": "function",
      "path": "src/auth/login.ts",
      "line": 27,
      "status": "modified",
      "callers": 0,
      "callerFiles": 0,
      "callerAreas": [],
      "top": [],
      "tests": []
    }
  ],
  "tests": [],
  "untested": [
    "logout src/auth/login.ts:27"
  ],
  "lastEdit": 1797731435926.6873,
  "governing": [],
  "proposed": [
    {
      "slug": "store-clear-drops-every-session",
      "kind": "gotcha",
      "title": "store.clear drops every session",
      "status": "proposed",
      "file": ".sgx/notes/store-clear-drops-every-session.md",
      "body": "logout clears all sessions, not one."
    }
  ],
  "sessions": [
    {
      "id": "c0ffee00-0000-4000-8000-000000000000",
      "agent": "claude",
      "intent": "make logout clear only the caller's session",
      "outcome": "logout now takes the token and clears that session only.",
      "edited": [
        "src/auth/login.ts"
      ],
      "ended": 1797727885382,
      "state": "working"
    }
  ],
  "reach": [],
  "missing": [
    "1 changed symbol no test reaches"
  ]
}
```
<!-- /json:review -->

## reanchor

Notes whose symbol anchors moved or were renamed (`moved`, with `from`, `to` and `how`), and anchors with more than one candidate, left alone (`ambiguous`).

<!-- json:reanchor -->
```sh
sgx reanchor --dry-run --json
```

```json
{
  "moved": [],
  "ambiguous": []
}
```
<!-- /json:reanchor -->

## init

One object per file `init` would change or did change. `changes` is empty for a file already wired; `note` explains a file it left alone, or, for `init --global`, the `claude mcp add` line to run when `claude` isn't on PATH. `eject` and the `--global` forms print the same shape, with absolute paths for the user's files.

<!-- json:init -->
```sh
sgx init --claude --dry-run --json
```

```json
[
  {
    "file": ".claude/settings.json",
    "changes": [
      "add hooks.SessionStart → bun /path/to/sgx/src/cli.ts hook",
      "add hooks.UserPromptSubmit → bun /path/to/sgx/src/cli.ts hook"
    ]
  },
  {
    "file": ".mcp.json",
    "changes": [
      "add mcpServers.sgx → bun /path/to/sgx/src/cli.ts mcp"
    ]
  }
]
```
<!-- /json:init -->

With an enabled list that doesn't cover the repository (docs/v2/enabled-projects.md), `init` adds one more object: `{ "file": "<config dir>/config.json", "changes": ["add <root> to enabled"] }`.

## status

What `/sgx` shows in Claude Code: whether sgx's hook and MCP server run in this checkout, the line of configuration that decides it (`why`), and the MCP tools offered here. `tools` is empty while sgx is off. The text form adds how to switch it and the command list from `sgx help`.

<!-- json:status -->
```sh
sgx status --json
```

```json
{
  "root": "/work/app",
  "on": true,
  "why": "no enabled list in /home/dev/.config/sgx/config.json, so sgx runs everywhere",
  "tools": [
    "explore",
    "read"
  ]
}
```
<!-- /json:status -->

## enabled

The enabled list (docs/v2/enabled-projects.md). `enabled` is `null` when there is no list, which means every repository; `error` says why the file couldn't be read, in which case sgx runs nowhere. `here` is whether the repository the command ran in is covered. `sgx enable` and `sgx disable` print `{ file, dir, changed, enabled }`: the directory added or removed, whether the file changed, and the list after. `sgx enabled --prune` prints `{ file, removed }`: the entries dropped because their directory is gone.

<!-- json:enabled -->
```sh
sgx enabled --json
```

```json
{
  "file": "/home/dev/.config/sgx/config.json",
  "enabled": null,
  "disabledProjects": [],
  "error": null,
  "root": "/work/app",
  "here": true
}
```
<!-- /json:enabled -->

## toggle

The checkout directory, config file and new state after one toggle. Use `sgx enabled --json` to inspect the state without changing it.

<!-- json:toggle -->
```sh
sgx toggle --json
```

```json
{
  "file": "/home/dev/.config/sgx/config.json",
  "dir": "/work/app",
  "enabled": false
}
```
<!-- /json:toggle -->

## read

The requested source in order. Each reading has its original text and inclusive line numbers.
A partial reading has a `next` selector. Check `pending` for deferred targets and `issues` for failures.

<!-- json:read -->
```sh
sgx read src/auth/login.ts#login src/util/format.ts:1-3 --json
```

```json
{
  "budget": 40000,
  "readings": [
    {
      "target": "src/auth/login.ts#login",
      "path": "src/auth/login.ts",
      "symbol": "login",
      "start": 17,
      "end": 25,
      "text": "export function login(user: User, opts: LoginOpts = {}): Session {\n  if (!validate(user)) {\n    throw new Error(\"invalid user\");\n  }\n  const token = `${formatName(user.name)}-${opts.remember ? \"long\" : \"short\"}`;\n  const session: Session = { token, user };\n  store.set(session);\n  return session;\n}\n",
      "related": [
        "src/auth/types.ts#User",
        "src/auth/types.ts#LoginOpts"
      ]
    },
    {
      "target": "src/util/format.ts:1-3",
      "path": "src/util/format.ts",
      "start": 1,
      "end": 3,
      "text": "// note\n/** Normalise a display name. */\nexport function formatName(name: string): string {\n",
      "related": []
    }
  ],
  "issues": [],
  "pending": [],
  "truncated": false
}
```
<!-- /json:read -->

## explore

The feature map includes selectors and reasons, with an embedded source batch. `truncated` signals a budget limit.

<!-- json:explore -->
```sh
sgx explore login --json
```

```json
{
  "query": "login",
  "files": [
    {
      "path": "src/auth/login.ts",
      "reason": "path match",
      "selector": "src/auth/login.ts#login",
      "notes": [
        "accepted Sessions are stored once per login (.sgx/notes/sessions-are-stored-once-per-login.md)",
        "proposed Should tokens expire? (.sgx/notes/should-tokens-expire.md)"
      ]
    },
    {
      "path": "src/auth/types.ts",
      "reason": "search match",
      "selector": "src/auth/types.ts#LoginOpts",
      "notes": []
    }
  ],
  "source": {
    "budget": 11347,
    "readings": [
      {
        "target": "src/auth/login.ts#login",
        "path": "src/auth/login.ts",
        "symbol": "login",
        "start": 17,
        "end": 25,
        "text": "export function login(user: User, opts: LoginOpts = {}): Session {\n  if (!validate(user)) {\n    throw new Error(\"invalid user\");\n  }\n  const token = `${formatName(user.name)}-${opts.remember ? \"long\" : \"short\"}`;\n  const session: Session = { token, user };\n  store.set(session);\n  return session;\n}\n",
        "related": []
      },
      {
        "target": "src/auth/types.ts#LoginOpts",
        "path": "src/auth/types.ts",
        "symbol": "LoginOpts",
        "start": 6,
        "end": 8,
        "text": "export interface LoginOpts {\n  remember?: boolean;\n}\n",
        "related": []
      }
    ],
    "issues": [],
    "pending": [],
    "truncated": false
  },
  "truncated": false
}
```
<!-- /json:explore -->

## doctor

The enabled list, configured host scopes, tools, index and cached model. Unavailable indexes have fewer fields. `runtime` reports a local build fingerprint, managed connection count, older process IDs and warnings. `daemon` is the running sgx daemon's `pid`, `port` and `build`, or null when none runs. Each host's `command` is whether it has `/sgx` (Claude Code) or `$sgx` (Codex), from `sgx init` in this repository or `sgx init --global`.

<!-- json:doctor -->
```sh
sgx doctor --json
```

```json
{
  "version": "0.7.0",
  "enabled": true,
  "enabledMode": "all",
  "hosts": [
    {
      "client": "claude",
      "global": {
        "mcp": false,
        "hooks": []
      },
      "project": {
        "mcp": false,
        "hooks": []
      },
      "missing": [
        "SessionStart",
        "UserPromptSubmit"
      ],
      "mcp": false,
      "tools": [
        "explore",
        "read"
      ],
      "command": false
    },
    {
      "client": "codex",
      "global": {
        "mcp": false,
        "hooks": []
      },
      "project": {
        "mcp": false,
        "hooks": []
      },
      "missing": [
        "SessionStart",
        "UserPromptSubmit"
      ],
      "mcp": false,
      "tools": [
        "explore",
        "read"
      ],
      "command": false
    }
  ],
  "errors": [],
  "model": {
    "id": "Snowflake/snowflake-arctic-embed-xs@d8c8652",
    "enabled": false,
    "status": "disabled"
  },
  "index": {
    "schema": 22,
    "extractor": 3,
    "search": 3,
    "epoch": 2,
    "lastIndex": 1797731435450,
    "pending": false,
    "expected": {
      "schema": 22,
      "extractor": 3,
      "search": 3
    },
    "files": 23,
    "changed": 0,
    "status": "current"
  },
  "runtime": {
    "build": "2w6h0fhad8y7i",
    "managed": 0,
    "older": [],
    "warnings": []
  },
  "daemon": null,
  "recommendations": [
    "For claude, review sgx init --claude --dry-run (missing MCP, SessionStart, UserPromptSubmit, PreToolUse).",
    "Run sgx init --global (or sgx init --claude here) to add /sgx to Claude Code."
  ]
}
```
<!-- /json:doctor -->

## learn

Local draft candidates and possible conflicts. A dry run does not write proposals.

<!-- json:learn -->
```sh
sgx learn --dry-run --json
```

```json
{
  "drafts": [],
  "added": 0,
  "findings": [],
  "dryRun": true
}
```
<!-- /json:learn -->

## trace

Forward paths from a symbol, with evidence locations and an inference flag.

<!-- json:trace -->
```sh
sgx trace login --depth 2 --json
```

```json
{
  "query": "login",
  "reverse": false,
  "depth": 2,
  "targets": [
    {
      "handle": "@twtp1",
      "qualname": "login",
      "kind": "function",
      "path": "src/auth/login.ts",
      "line": 17
    }
  ],
  "steps": [
    {
      "from": {
        "handle": "@twtp1",
        "qualname": "login",
        "kind": "function",
        "path": "src/auth/login.ts",
        "line": 17
      },
      "to": {
        "handle": "@b0q5q",
        "qualname": "formatName",
        "kind": "function",
        "path": "src/util/format.ts",
        "line": 3
      },
      "kind": "calls",
      "confidence": 1,
      "path": "src/auth/login.ts",
      "line": 21,
      "inferred": false,
      "depth": 1
    },
    {
      "from": {
        "handle": "@twtp1",
        "qualname": "login",
        "kind": "function",
        "path": "src/auth/login.ts",
        "line": 17
      },
      "to": {
        "handle": "@f0daw",
        "qualname": "validate",
        "kind": "function",
        "path": "src/auth/login.ts",
        "line": 9
      },
      "kind": "calls",
      "confidence": 0.9,
      "path": "src/auth/login.ts",
      "line": 18,
      "inferred": false,
      "depth": 1
    }
  ],
  "truncated": false,
  "match": "exact"
}
```
<!-- /json:trace -->

## impact

Reverse paths to affected code. The links retain their forward direction.

<!-- json:impact -->
```sh
sgx impact src/auth/login.ts#login --depth 2 --json
```

```json
{
  "query": "src/auth/login.ts#login",
  "reverse": true,
  "depth": 2,
  "targets": [
    {
      "handle": "@twtp1",
      "qualname": "login",
      "kind": "function",
      "path": "src/auth/login.ts",
      "line": 17
    }
  ],
  "steps": [
    {
      "from": {
        "handle": "@jwcqd",
        "qualname": "testLogin",
        "kind": "function",
        "path": "tests/login.ts",
        "line": 3
      },
      "to": {
        "handle": "@twtp1",
        "qualname": "login",
        "kind": "function",
        "path": "src/auth/login.ts",
        "line": 17
      },
      "kind": "calls",
      "confidence": 1,
      "path": "tests/login.ts",
      "line": 4,
      "inferred": false,
      "depth": 1
    },
    {
      "from": {
        "handle": "@eqdyv",
        "qualname": "main",
        "kind": "function",
        "path": "src/cli.ts",
        "line": 3
      },
      "to": {
        "handle": "@twtp1",
        "qualname": "login",
        "kind": "function",
        "path": "src/auth/login.ts",
        "line": 17
      },
      "kind": "calls",
      "confidence": 1,
      "path": "src/cli.ts",
      "line": 5,
      "inferred": false,
      "depth": 1
    }
  ],
  "truncated": false,
  "match": "exact"
}
```
<!-- /json:impact -->

## across

Results by explicit checkout. The command skips transcript search.

<!-- json:across -->
```sh
sgx across login --repo . --json
```

```json
{
  "question": "login",
  "projects": [
    {
      "root": "/work/app",
      "answer": {
        "question": "login",
        "words": [
          "login"
        ],
        "notes": [
          {
            "file": ".sgx/notes/sessions-are-stored-once-per-login.md",
            "slug": "sessions-are-stored-once-per-login",
            "kind": "decision",
            "title": "Sessions are stored once per login",
            "status": "accepted",
            "source": "note",
            "excerpt": "A retry once created two sessions for one login.",
            "freshness": "current",
            "score": 1
          }
        ],
        "areas": [],
        "symbols": [
          {
            "kind": "function",
            "qualname": "login",
            "path": "src/auth/login.ts",
            "line": 17,
            "signature": "login(user: User, opts: LoginOpts = {}): Session",
            "via": "text",
            "matched": [
              "login"
            ],
            "excerpt": "export function login(user: User, opts: LoginOpts = {}): Session {",
            "excerptLine": 17
          },
          {
            "kind": "interface",
            "qualname": "LoginOpts",
            "path": "src/auth/types.ts",
            "line": 6,
            "signature": "interface LoginOpts",
            "via": "text",
            "matched": [
              "login"
            ],
            "excerpt": "export interface LoginOpts {",
            "excerptLine": 6
          }
        ],
        "history": [],
        "historyFirst": false,
        "sessions": []
      }
    }
  ],
  "skipped": [],
  "conventions": []
}
```
<!-- /json:across -->

## feedback

An explicit rating for a file and query.

<!-- json:feedback -->
```sh
sgx feedback helpful src/auth/login.ts "where are sessions saved" --json
```

```json
{
  "rating": "helpful",
  "file": "src/auth/login.ts"
}
```
<!-- /json:feedback -->

## metrics

File overlap with subsequent edit attempts, prompt volume, delays and ratings in this checkout.

<!-- json:metrics -->
```sh
sgx metrics --json
```

```json
{
  "lookups": 0,
  "repeated": 0,
  "empty": 0,
  "tasksWithEdits": 0,
  "tasksWithHits": 0,
  "suggestions": 0,
  "edited": 0,
  "hits": 0,
  "misses": 0,
  "chars": 0,
  "matchedChars": 0,
  "missedChars": 0,
  "unassessedChars": 0,
  "medianFirstEditMs": null,
  "helpful": 1,
  "irrelevant": 0,
  "mostMissed": []
}
```
<!-- /json:metrics -->
