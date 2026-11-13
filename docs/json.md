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

Indexes or refreshes the repository, then reports the index. `epoch` goes up by one each time a refresh changes something.

<!-- json:index -->
```sh
sgx index --json
```

```json
{
  "epoch": 2,
  "files": 23,
  "symbols": 67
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
      "qualname": "index.ts",
      "kind": "file",
      "path": "src/index.ts",
      "line": 3,
      "signature": "",
      "via": "text",
      "matched": [
        "login",
        "stor"
      ],
      "excerpt": "export type { User, Session, LoginOpts } from \"./auth/types.ts\";",
      "excerptLine": 3
    },
    {
      "qualname": "login",
      "kind": "function",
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
    }
  ],
  "history": [],
  "historyFirst": false,
  "sessions": []
}
```
<!-- /json:ask -->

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
        "slug": "sessions-are-stored-once-per-login",
        "kind": "decision",
        "title": "Sessions are stored once per login",
        "status": "accepted",
        "body": "A retry once created two sessions for one login.",
        "freshness": "current"
      },
      {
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
        "ended": 1794592112740,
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
      "ts": 1794592112740,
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
    "by": "2026-11-13",
    "created": "2026-11-13",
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
    "by": "2026-11-13",
    "created": "2026-11-13",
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
    "by": "2026-11-13",
    "created": "2026-11-13",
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
    "started": 1794592062740,
    "ended": 1794592112740,
    "intent": "make logout clear only the caller's session",
    "prompts": 1,
    "edited": [
      {
        "path": "src/auth/login.ts",
        "ts": 1794592082740,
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
        "ts": 1794592092740,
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
    "started": 1794592062740,
    "ended": 1794592112740,
    "intent": "make logout clear only the caller's session"
  },
  "asked": [
    "make logout clear only the caller's session"
  ],
  "edited": [
    {
      "path": "src/auth/login.ts",
      "count": 1,
      "ts": 1794592082740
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
      "ts": 1794592092740,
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
  "since": 1479235663720,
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
    "ref": "1c1a2e9dee50c57aa9f9cd1483b32299c987272a",
    "label": "HEAD (merge-base 1c1a2e9)",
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
  "lastEdit": 1794595663484.0151,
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
      "ended": 1794592112740,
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

One object per file `init` would change or did change. `changes` is empty for a file already wired; `note` explains a file it left alone. `eject` prints the same shape.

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
