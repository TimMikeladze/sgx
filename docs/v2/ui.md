# The web UI

`sgx ui` is for reading a codebase: what the project is, how it is built, what a file or a function
does, why it is that way, and who or what has been changing it. The same page shows what agents are
doing and what sgx tells them. This replaces the six screens in [design.md](design.md) "People".

The earlier UI had no way to read code. It drew areas and listed neighbours, and to see a function
you went back to the editor. It also showed nothing of the agent side: a person could not see the
text an agent gets when it opens a file.

## One thing at a time

Everything sgx knows is a thing with an id: the project, an area, a file, a symbol, a note, a commit,
a person, a pull request, a saved review, an agent session. Explore shows one thing in the middle
and what is connected to it on the right. Selecting a connected thing moves there. The levels of the
code are the same drawing at four zooms:

| Thing | The middle shows |
|---|---|
| Project | the README's first paragraph, the map of areas, the 30-day timeline |
| Area | its purpose, the map of its files and their imports, what other areas call into it |
| File | its source, with notes above the code they are anchored to |
| Symbol | the same source, scrolled to it and tinted, with its callers on the right |

Commits, people, pull requests and reviews show their detail and the connections diagram.

## Sections

The top bar holds four sections and the palette.

**Explore** (`#/`, `#/x/<id>`). Left: the file tree, with a count on files that have notes and a dot
on files an agent working now has edited. Middle: the thing. Right: for the project, what needs a
person, the agents, this week, teammates and busy areas with no notes; for anything else, its
neighbours in groups (notes, code, agent work, history), the file's outline, and the text an agent
gets when it opens the file.

**Memory** (`#/memory`, `#/memory/<slug>`). Notes and documents, filtered by kind and state. A note
shows its body, the code it is anchored to as source, the text agents receive and how many sessions
were shown it in the last two days, the commits since it was written, and the action that fits:
Accept, Reject, Decide, Still holds, Retire, Edit, Replace.

**Agents** (`#/agents`, `#/agents/<session>`). Left: every session, working first, filtered by agent,
state, area and words. Middle, with no session selected: which hosts are wired (the dry run of
`sgx init`), and a console that runs what an agent would receive, as the same text: the session-start
brief, the prompt brief, the notes on opening a file, and `ask`, `brief`, `graph`, `review`. With a
session selected: its intent, how it ended, each prompt with its edits and commands, files edited and
read, tests, the notes sgx showed it, the handoff and note drafting.

**Review** (`#/review`). The packet for the current change: what is missing before it merges, the
map with changed areas and callers into them, checks, notes it touches, notes it adds, who made it,
the changed symbols by reach, saving a verdict.

**Palette** (`⌘K` or `/`). Typing finds things by name; arrows and Enter open one. Enter with nothing
selected asks the question and groups the answer by where it came from.

The old routes (`#/atlas?area=`, `#/graph?id=`, `#/notes?slug=`, `#/session/<id>`, `#/sessions`)
redirect.

## Reading code

- The source is tokenized in the browser by a small lexer (`web/highlight.ts`): comments, strings,
  numbers and keywords for the indexed languages. No highlighter dependency; the bundle is built at
  startup and has to stay small.
- A note anchored to a symbol is drawn above the symbol, over its doc comment when it has one. A note anchored to the file or
  its directory is drawn above line 1.
- A definition line shows its caller count at the right edge. Selecting it selects the symbol.
- An identifier the index resolved to a definition (a `calls`, `references`, `extends` or
  `implements` edge of confidence 0.9 and up, on that line) is a link to it. An import line links to
  the file it resolves to.
- `?line=N` scrolls to a line, which is how Ask results and callers land.

## Maps

`web/flowmap.tsx` draws both maps with the layout in `layout.ts`: boxes in columns, an arrow means
"imports", further right is what the rest is built on. At rest it draws the transitive reduction;
hovering or selecting a box shows all of its imports with counts, solid out and dashed in. The area
map draws up to 24 files, the most imported first, and lists the rest under it.

## API added for this

| Route | Returns |
|---|---|
| `GET /api/tree` | every indexed file: path, language, lines, notes anchored in it, agents editing it now, whether it is a test |
| `GET /api/source?path=` | the file's text, summary, symbols with caller and test counts, notes with the line they sit on, links from identifiers to definitions, import lines, and the brief an agent gets on opening it |
| `GET /api/area?key=` | as before, plus the area's files and the imports among them |
| `GET /api/wiring` | per host, the files `sgx init` would still change |
| `GET /api/tool?name=&input=` | the text an agent receives from `start`, `prompt`, `open`, `ask`, `brief`, `graph` or `review` |
| `GET /api/session?id=` | as before, plus the notes sgx showed that session |
| `GET /api/note?slug=` | as before, plus the text delivered to agents and the count of sessions shown it |

`/api/source` serves only paths in the index, capped at 600 KB. The builders are in `explore.ts`.

## Look

- Hue means what kind of thing something is: blue for code, amber for notes, green for agent work,
  grey for history. Orange and red are states (stale, failed, needs a person). The chrome itself has
  no hue: primary buttons and selection are the text colour and a surface tint.
- The face says who wrote it. Notes, purposes, the README summary and commit messages are set in a
  serif; code, paths and symbols in the monospace; everything sgx derives in the system sans. System
  fonts only: the UI runs on loopback and loads nothing from the network.
- Panes meet at one-pixel lines. Lists are rows with dividers, not cards. Boxes are for map nodes.
- Light, dark and system themes, phone width down to 360px with no horizontal page scroll.
