# The web UI

`sgx ui` is the project's memory, for the people and the agents working on it. A person asks it how
something works, reads code with the notes that apply to it, decides what agents proposed, and sees
what agents are doing and what sgx tells them. Agents get the same knowledge through hooks and the
MCP tools; every screen that shows a note or an answer also shows the text an agent receives for it.

The UI before this one was a code explorer with the notes in a list beside it. Deciding a proposed
note took opening it from the list and coming back, once per note. Asking a question only worked
inside the palette, so an answer had no address. Memory opened on an empty pane.

## The loop the UI is built on

Agents propose notes and ask questions. A person accepts, rejects or decides them. Accepted and
proposed notes are put in an agent's context when it opens the code they are anchored to. The
project page states where each part of that loop stands, Memory is where the deciding happens, and
Agents shows the receiving end.

## Sections

The top bar holds the project menu, four sections, the find-or-ask field and the theme. The project
menu lists the repositories sgx has opened on this machine and opens another by path; the server
keeps each one it opened, and the page shows the one named by `?p=<id>`
(docs/v2/project-switcher.md).

**Explore** (`#/`, `#/x/<id>`). Left: the file tree, with a count on files that have notes and a dot
on files an agent working now has edited. The project page shows, top to bottom: the README's first
paragraph, an ask field with example questions, the state of the memory in three sentences (what is
written down, whether it reaches agents, which busy areas have nothing written), the map of areas,
and the 30-day timeline. Its right column lists what needs a person, the agents, teammates and this
week. An area shows its purpose, the map of its files and their imports, and what other areas call
into it. A file shows its source with notes above the code they are anchored to. A symbol is the
same source scrolled to it, with its callers on the right. Commits, people, pull requests and
reviews show their detail and the connections diagram.

**Memory** (`#/memory`, `#/memory/<slug>`, `?view=review|all`). Two lists over one reader.

- *To review* is the queue: questions for a person, accepted notes whose code changed, and notes
  agents proposed, in that order. It is the default when anything waits. The first item is open
  without a click. `J` and `K` move through the queue, `A` accepts (or confirms a stale note still
  holds), `X` rejects (or retires), `E` edits. After a decision the next item opens.
- *All notes* is the library, grouped by area and filtered by kind, state and words. With no note
  open it shows every area with its purpose and what is written down about it, and the areas with
  nothing.

The reader shows a note's body, then the code it is anchored to as source, then the text agents
receive and how many sessions were shown it in the last two days, then the commits since it was
written. The actions are Accept, Reject, Decide, Still holds, Retire, Restore, Edit, Replace and
Find where it moved.

**Ask** (`#/ask?q=`). The field on the project page, the palette and the top bar all land here. The
answer is grouped by where it came from: notes, the map of areas, the code, history, earlier
sessions. Beside it is the text an agent gets for the same question from `sgx ask`, and Explain,
which has Claude write a cited answer from what was found. An answer has an address, so it can be
linked from a note or a pull request.

**Agents** (`#/agents`, `#/agents/<session>`). Left: every session, working first, filtered by agent,
state, area and words. With no session selected: which hosts are wired (the dry run of `sgx init`)
and a console that returns the text each hook and tool gives an agent. With a session selected: its
intent, how it ended, each prompt with its edits and commands, files edited and read, tests, the
notes sgx showed it, the handoff and note drafting.

**Review** (`#/review`). The packet for the current change: what is missing before it merges, the
map with changed areas and callers into them, checks, notes it touches, notes it adds, who made it,
the changed symbols by reach, saving a verdict.

**Palette** (`⌘K` or `/`). Typing finds things by name. Enter opens the first hit when the text is one
word and asks it as a question when it is a sentence; the arrows move between the hits and the Ask
row.

Routes of the UIs before this one are not redirected.

## Reading code

- The source is tokenized in the browser by a small lexer (`web/highlight.ts`): comments, strings,
  numbers and keywords for the indexed languages.
- A note anchored to a symbol is drawn above the symbol, over its doc comment when it has one. A
  note anchored to the file or its directory is drawn above line 1.
- A definition line shows its caller count at the right edge. Selecting it selects the symbol.
- An identifier the index resolved to a definition (a `calls`, `references`, `extends` or
  `implements` edge of confidence 0.9 and up, on that line) is a link to it. An import line links to
  the file it resolves to.
- `?line=N` scrolls to a line, which is how Ask results and callers land.

## Maps

`web/flowmap.tsx` draws both maps with the layout in `layout.ts`: boxes in columns, an arrow means
"imports", further right is what the rest is built on. At rest it draws the transitive reduction;
hovering or selecting a box shows all of its imports with counts, solid out and dashed in. An area's
box says how many notes are anchored in it, in amber. The area map draws up to 24 files, the most
imported first, and lists the rest under it.

## API

| Route | Returns |
|---|---|
| `GET /api/overview` | the atlas, sessions, what needs a person, the digest, and `memory`: notes by kind and status, areas with and without notes, and how many notes reached how many sessions in the last two days |
| `GET /api/tree` | every indexed file: path, language, lines, notes anchored in it, agents editing it now, whether it is a test |
| `GET /api/source?path=` | the file's text, summary, symbols with caller and test counts, notes with the line they sit on, links from identifiers to definitions, import lines, and the brief an agent gets on opening it |
| `GET /api/area?key=` | the area, its notes and sessions, its files and the imports among them |
| `GET /api/wiring` | per host, the files `sgx init` would still change |
| `GET /api/tool?name=&input=` | the text an agent receives from `start`, `prompt`, `open`, `ask`, `brief`, `graph` or `review` |
| `GET /api/session?id=` | the session, plus the notes sgx showed it |
| `GET /api/note?slug=` | the note, the text delivered to agents and the count of sessions shown it |

`/api/source` serves only paths in the index, capped at 600 KB. The builders are in `explore.ts`.

## Look

The look follows Vercel's dashboard: greys for the chrome, Geist and Geist Mono, one-pixel borders,
small radii, and dense rows.

- Black and near-black panes in the dark theme, white and #fafafa in the light one. The chrome has no
  hue: the active section is underlined in the text colour, primary buttons are the text colour, and
  selection is a grey surface.
- Hue means what kind of thing something is: blue for code, amber for notes, green for agent work,
  grey for history. Orange and red are states (stale, failed, needs a person).
- A note is the one tinted surface. Wherever a note appears as a note (above code, at the top of the
  reader) it sits on the amber wash, and its kind is an amber pill. A question's pill is red.
- Geist for everything sgx and people wrote, Geist Mono for code, paths and symbols, and for text
  exactly as an agent receives it. Both are variable `woff2` files in `web/fonts/` (SIL OFL 1.1),
  bundled with the UI, because the UI runs on loopback and loads nothing from the network.
- Sizes: 11 for pills and keys, 12 for detail, 13 for the interface and code rows, 13.5 for note
  bodies, 16 for a page title, 20 for a note's title. Rows are 24 px in the tree and about 32 px in
  lists; pages are padded 20 px.
- The top bar is one 44 px row: the project, the four sections as underlined tabs, find-or-ask on
  `⌘K`, and the theme as three icon buttons (system, light, dark).
- On a wide screen the note reader puts what agents get and the commits since in a column beside the
  note; below 1320 px it is one column.
- Panes meet at one-pixel lines. Lists are rows with dividers. Boxes are for map nodes and notes.
- No component library: the bundle is built in-process when `sgx ui` starts, so the controls are a
  few Tailwind classes in `web/ui.tsx`.
- Light, dark and system themes, phone width down to 360px with no horizontal page scroll.
