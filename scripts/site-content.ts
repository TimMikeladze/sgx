/**
 * The landing page's composition: what it says, in what order, and which of the README's captured
 * examples each block shows.
 *
 * Headlines and prose are landing-page copy and live here. Examples never do: `terminal()` and
 * `snippet()` are references that `renderPage` resolves against `README.md` and throws on if the
 * block has gone. So every command on the page is one that was really run, and editing a README
 * example breaks the build instead of leaving the page stale. See `docs/landing-page.md`.
 */

/** Every glyph the page can draw. The SVG for each lives in the renderer, because it is markup. */
export type IconName =
  | "search" | "file" | "expand" | "layers" | "gauge" | "shield" | "radius" | "spark"
  | "code" | "grid" | "folders" | "bolt" | "scale" | "help" | "terminal" | "repeat"
  | "signature" | "pull-request" | "activity" | "trend" | "book" | "copy" | "chevron" | "download"
  | "sun" | "moon" | "monitor";

/** A fenced block in the README, found by a `$` command line inside it. */
export const terminal = (command: string): Ref => ({ command });
/**
 * A fenced block found by a line of text that appears in it and nowhere else. A block with no `$`
 * line has nothing to put on the panel's bar, so `label` names what produced it.
 */
export const snippet = (contains: string, label?: string): Ref => ({ contains, label });

export type Ref = { command: string; contains?: never; label?: never } | { contains: string; label?: string; command?: never };

/** A figure read out of a resolved block, so the number on the page is the number in the README. */
export interface Stat {
  label: string;
  /** First capture group is the value. */
  from: RegExp;
}

export interface Note {
  title: string;
  body: string;
}

export interface Tile {
  /** Two or three characters for the tile. */
  short: string;
  name: string;
  badge: string;
}

/**
 * A capability section is an H2, one to three sentences naming the option that turns it on, and the
 * real artefact below. There is no eyebrow above the H2: the heading is the label.
 */
export type Section =
  | { kind: "steps"; id: string; title: string; lede: string; steps: (Note & { command: string })[] }
  | { kind: "split"; id: string; title: string; lede: string; notes: Note[]; panels: Ref[]; caption?: string }
  | { kind: "cards"; id: string; title: string; lede: string; cards: (Note & { block: Ref })[] }
  | { kind: "annotated"; id: string; title: string; lede: string; block: Ref; notes: Note[] }
  | { kind: "tiles"; id: string; title: string; lede: string; tiles: Tile[]; footnote: string }
  | { kind: "measured"; id: string; title: string; lede: string; block: Ref; stats: Stat[]; footnote: string }
  | { kind: "columns"; id: string; title: string; lede: string; columns: { heading: string; items: string[] }[]; link: { text: string; href: string } }
  | { kind: "questions"; id: string; title: string; questions: Note[] }
  | { kind: "start"; id: string; title: string; lede: string; panels: Ref[]; notes: Note[] };

/**
 * A project link in the header, the footer, or both. `icon` names one of the renderer's inline
 * SVGs; `"text"` renders the label as an ordinary link instead, which is how the site's own address
 * appears — a domain is not a brand mark, so it is never drawn as one.
 */
export interface Social {
  /** The accessible name. For an icon it is the link's only text; for `"text"` it is the link. */
  label: string;
  /** A URL, or `repo` for the repository this site was built from. */
  href: string;
  icon: "github" | "x" | "linkedin" | "discord" | "text";
  /** Where the icon appears. Header icons are never hidden at small widths. */
  where: ("header" | "footer")[];
}

export interface Page {
  tagline: string;
  /** Where the built site is served. Canonical URLs, the sitemap and `llms.txt` are written from it. */
  origin: string;
  /** Header and footer icon links, in order. The SVG for each `icon` lives in the renderer. */
  social: Social[];
  /** The header's text links on the landing page. `#id` links must name a section below. */
  nav: { text: string; href: string }[];
  hero: {
    headline: string;
    /** Two or three sentences, markdown: the dependency and the maker are linked. The first sentence is the meta description. */
    lede: string;
    /** The install command, shown as the primary control and copied by a button. */
    install: string;
    /** The one solid control. */
    primary: { text: string; href: string; icon: IconName };
    /** The agent-readable files the build writes, listed in a disclosure beside the install chip. `copy` marks the one the button copies as text. */
    agents: { label: string; href: string; copy?: boolean }[];
  };
  /** The footer: a credit line in prose, then the link columns, then the copyright. */
  footer: {
    credit: string;
    columns: { heading: string; links: { label: string; href: string }[] }[];
    copyright: string;
  };
  sections: Section[];
  /** The reference page's own heading: the README, rendered on a page of its own. */
  reference: { title: string; lede: string };
}

export const PAGE: Page = {
  tagline: "Local · SQLite · CLI, MCP, hooks and a web UI",
  origin: "https://sgx.sh",

  social: [
    { label: "TimMikeladze/sgx on GitHub", href: "repo", icon: "github", where: ["header", "footer"] },
    { label: "linesofcode on X", href: "https://x.com/linesofcode", icon: "x", where: ["header", "footer"] },
    { label: "tim-mikeladze on LinkedIn", href: "https://www.linkedin.com/in/tim-mikeladze", icon: "linkedin", where: ["header", "footer"] },
    { label: "linesofcode on Discord", href: "https://discord.com/users/linesofcode", icon: "discord", where: ["footer"] },
  ],

  nav: [
    { text: "Usage", href: "#usage" },
    { text: "Why a graph", href: "#why-graph" },
    { text: "For agents", href: "#for-agents" },
  ],

  hero: {
    headline: "Stop paying context to find code",
    lede: "sgx is a local code knowledge graph that lets coding agents ask in symbols instead of reading files. Built on [tree-sitter](https://tree-sitter.github.io/tree-sitter/) and SQLite, it answers `find`, `outline`, `impact` and `check` from one index, to a person and to a model alike. Made by [linesofcode](https://x.com/linesofcode).",
    install: "bunx sgx.sh init --global",
    primary: { text: "Documentation", href: "reference", icon: "book" },
    agents: [
      { label: "llms.txt — the whole page as Markdown, for a model", href: "llms.txt" },
      { label: "AGENTS.md — install, the tools, and the three mistakes", href: "AGENTS.md" },
      { label: "Copy page as Markdown", href: "index.md", copy: true },
    ],
  },

  sections: [
    {
      kind: "steps",
      id: "usage",
      title: "Three commands to start",
      lede: "Run `bunx sgx.sh init --claude` once in a repository and your agent has the graph. From then on it asks with `find`, `outline` and `show` in place of grep and whole-file reads, and `check` runs after every edit.",
      steps: [
        {
          title: "Index the repository",
          command: "sgx init --claude",
          body: "`init` creates `.sgx/graph.db` and runs the first index. `--claude` merges the MCP server and the two hooks into the repository's own config, keeping whatever is already there. `watch` keeps it current; read commands refresh first.",
        },
        {
          title: "Ask in symbols",
          command: "sgx find login --limit 3",
          body: "`find` returns the symbol, not a list of files: kind, signature, location and a handle that survives edits to its body. `outline`, `show` and `context` answer at higher fidelity when the task needs it.",
        },
        {
          title: "Guard the edit",
          command: "sgx check --all",
          body: "`check` reports removed exports, stale callers of changed signatures, cycles, architecture-rule violations and untested changes. The post-edit hook runs it on the file just written and prints nothing when clean.",
        },
      ],
    },

    {
      kind: "cards",
      id: "why-graph",
      title: "Why a graph, not grep",
      lede: "Text search answers where a string appears. A graph answers what the code is and what it touches: `find` for the definition, `impact` for callers and tests, `docs` for the prose that governs it. Every edge carries a confidence, so a guess prints `~` instead of posing as fact.",
      cards: [
        {
          title: "A definition, not every mention",
          block: terminal("sgx find login --limit 3"),
          body: "`find` ranks exact and prefix names first and prints kind, signature and location. The definition, the import and the comment stop being three matches to tell apart.",
        },
        {
          title: "Callers, tests and history",
          block: terminal("sgx impact login --depth 1"),
          body: "`impact` follows `calls` and `imports` edges outward, then adds the tests that reach the target and the files git says change with it. No amount of grepping `login` produces the second half.",
        },
        {
          title: "The document that governs it",
          block: terminal("sgx docs src/auth/login.ts"),
          body: "A `covers:` line in a document's front matter becomes an edge to the code it describes. A search for the function name never finds the design note that explains it; the graph does.",
        },
      ],
    },

    {
      kind: "split",
      id: "for-you",
      title: "See consequences before you merge",
      lede: "`sgx impact --diff` reads your working diff as callers, tests and co-change partners, and `sgx github pr <n>` does the same for a pull request. `sgx ui` serves that graph on 127.0.0.1 when you would rather look than type.",
      notes: [
        {
          title: "Review a change as its consequences",
          body: "`impact` and `github pr` report the same three things: who calls it, which tests reach it, which files move with it. You read what a change touches instead of reconstructing it from the diff.",
        },
        {
          title: "Run only the tests that matter",
          body: "`sgx tests --diff | xargs bun test` selects the tests a working diff can reach. The edge is three-hop reachability, which is generous, so it over-selects rather than misses.",
        },
        {
          title: "Catch drift in CI",
          body: "`check` exits 1 on errors and `docs --stale` exits 1 when a document has fallen behind the code it covers. Both drop into a pre-commit hook or a pipeline as they are.",
        },
        {
          title: "Nothing to host",
          body: "Indexing, analysis and the UI run on your machine, and `SGX_OFFLINE=1` stops the two paths that could reach a network. The graph is one SQLite file you can delete.",
        },
      ],
      panels: [terminal("sgx github pr 42"), terminal("sgx tests login")],
      caption: "A pull request as a blast radius, from the recorded GitHub fixture.",
    },

    {
      kind: "split",
      id: "for-agents",
      title: "Cheaper turns for your agent",
      lede: "`bunx sgx.sh init --claude` wires an MCP server and two hooks: `SessionStart` hands the agent a repo map, and `PostToolUse` tells it what each edit broke. It then asks for symbols and pays for what it reads, with `context --budget` capping the total.",
      notes: [
        {
          title: "It starts oriented",
          body: "`SessionStart` emits the repo map at up to 1,500 estimated tokens plus open errors, so the first turn is not a directory walk. After a compaction it resets the ledger, because the earlier bodies are gone from the model's context.",
        },
        {
          title: "It pays for a budget",
          body: "`context` takes a task and a token budget and prints what it spent. What did not fit is named with its score and the command that expands it, so nothing is silently truncated.",
        },
        {
          title: "It never rereads",
          body: "`show` and `context` remember the bodies already sent in a session. Unchanged source comes back as `≡ unchanged since sent`; changed bodies are resent and marked.",
        },
        {
          title: "It hears about breakage at once",
          body: "`PostToolUse` reindexes the file just written and checks it against HEAD. The agent is told which call sites its signature change left behind before the tests run, and the hook prints nothing when the edit is clean.",
        },
      ],
      panels: [terminal("sgx context login --budget 200"), terminal("sgx hook post-edit")],
      caption: "Top: a 200-token context pack. Bottom: the post-edit hook's real response to a changed signature.",
    },

    {
      kind: "cards",
      id: "cost",
      title: "Symbols cost less than files",
      lede: "An agent without an index greps, gets every mention back, and reads whole files to tell them apart. `find`, `outline` and `show --level` are the replacement, and each one prints what it cost.",
      cards: [
        {
          title: "A symbol, not a list of files",
          block: terminal("sgx find login --limit 3"),
          body: "One line per hit: kind, signature, path and line, and a handle to expand it later. `find` searches names, paths and docs, and boosts exact and prefix names before the limit applies.",
        },
        {
          title: "A skeleton that prices itself",
          block: terminal("sgx outline src/auth/store.ts"),
          body: "The header carries the outline's estimate against the whole file, so the saving is on the page rather than in the pitch. Bodies collapse to `{ … 3 lines }`, each still addressable.",
        },
        {
          title: "Only the symbol the task needs",
          block: terminal("sgx show validate --level 1"),
          body: "`show --level` moves one symbol up the ladder — location, signature, docs and members, full source. The rest of the file never enters the context window.",
        },
      ],
    },

    {
      kind: "split",
      id: "context",
      title: "Context sized to a budget",
      lede: "The expensive part of an agent is not finding code, it is sending too much of it. `context` takes a task and a budget and returns the code worth paying for, in a form that is stable enough to cache.",
      notes: [
        {
          title: "The fidelity ladder",
          body: "L0 is a location and a name, L1 a signature, L2 documentation and a member outline, L3 the source. `show --level` picks one; `outline` elides bodies and prints its own estimate against the full file.",
        },
        {
          title: "Seeded, then ranked",
          body: "Explicit handles, paths, identifier terms and optionally the git working set seed a personalized PageRank. The strongest seeds receive source before the remaining space goes to their neighbours; generic terms carry less weight.",
        },
        {
          title: "What it dropped",
          body: "The footer lists the candidates that did not fit with their scores and the command to expand any of them. Output is deterministic for the same graph, sources and ledger.",
        },
        {
          title: "Sent once",
          body: "`show` and `context` remember the body hashes sent in a session. Unchanged source comes back as `≡ unchanged since sent`; changed bodies are resent and marked changed. On a replayed run the ledger saved 58% of bytes.",
        },
      ],
      panels: [terminal("sgx map --budget 200")],
      caption: "A repository map ranked into a 200-token estimate.",
    },

    {
      kind: "cards",
      id: "guards",
      title: "Told before the tests run",
      lede: "Three findings an agent cannot see from the file it is editing. All three are real output, and all three are what the `PostToolUse` hook prints when it is not silent.",
      cards: [
        {
          title: "An import cycle you did not mean to add.",
          block: terminal("sgx check --all"),
          body: "`check` exits 1 for errors and 0 for warnings, so it drops into a pre-commit hook. Architecture rules and the test globs live in a repository-local `sgx.json`.",
        },
        {
          title: "A signature that moved under its callers.",
          block: terminal("sgx changes --since 2"),
          body: "`changes` prints committed symbol changes since an epoch, old signature to new. An agent resuming after a compaction reads what happened while it was away.",
        },
        {
          title: "A file someone else has already changed.",
          block: snippet("open-pr"),
          body: "The warning reads the pull request cache, never the network, so it costs the post-edit hook nothing. `sgx github review <n>` prints the same findings scoped to one pull request.",
        },
      ],
    },

    {
      kind: "split",
      id: "documents",
      title: "Documents that go stale loudly",
      lede: "A repository is not only code. A document declares what it governs in its front matter, the graph carries an edge from it to every file it covers, and `check` reports the ones your change has left behind — in the same hook that reads the code.",
      notes: [
        {
          title: "A document says what it governs",
          body: "`covers:` in the front matter takes globs or paths. Every other top-level key becomes a searchable symbol, scalars included, and `owner` rides along on every finding.",
        },
        {
          title: "Three sources, three confidences",
          body: "A `covers:` glob is 1.0 because the document said so, a resolved link 0.9, a fenced block naming a path 0.7. A path mentioned in prose is never a source — inference that noisy would make the finding worthless.",
        },
        {
          title: "Behind is a commit count",
          body: "How many commits touched a covered file after the document last moved. `sgx docs --stale` sweeps the repository and exits 1, so it works as a CI gate; a `deprecated` status never fires.",
        },
        {
          title: "A claim, not a measurement",
          body: "A glob can be wrong, a link can point at the wrong file, and a document can be current with an old timestamp. The finding names the document, the file and the count, and lets you judge.",
        },
      ],
      panels: [terminal("sgx docs --stale"), snippet("stale-doc docs/auth.md", "sgx check")],
      caption: "The same warning reaches the agent through the post-edit hook.",
    },

    {
      kind: "annotated",
      id: "impact",
      title: "Read a change as consequences",
      lede: "`impact` combines three kinds of evidence for one target or a whole working diff, and labels which is which rather than merging them into a single confident answer.",
      block: terminal("sgx impact login --depth 1"),
      notes: [
        {
          title: "Callers and importers come from the graph.",
          body: "Syntactic resolution with explicit confidence; inferred relationships print `~`. This is not a type-checked call graph and does not claim to be one.",
        },
        {
          title: "Tests are the ones that reach the target.",
          body: "`sgx tests --diff | xargs bun test` runs only the tests a working diff can affect. The edge is three-hop reachability, which is generous — `enrich --edges` exists to prune it.",
        },
        {
          title: "Co-change is evidence git has and the parser does not.",
          body: "Files that keep moving together, with support and commit count, mined from one `git log --raw --numstat` pass over the last 2,000 commits when HEAD moves.",
        },
        {
          title: "A pull request is a blast radius.",
          body: "`sgx github pr <n>` resolves the changed paths into the graph and answers with the same report, plus the reviewers the file history suggests and any downstream repositories.",
        },
      ],
    },

    {
      kind: "split",
      id: "semantics",
      title: "Find code by what it does",
      lede: "The graph is syntactic, so `sgx find auth` misses `SessionStore` and `validateCredentials`. `sgx enrich` judges every eligible symbol into a concept — one request per symbol, three questions each, every answer carrying the model's own confidence.",
      notes: [
        {
          title: "A vocabulary from the repository",
          body: "Half the concepts are universal roles; half are derived from the repository's own directories, package names and detected flavors. Nothing is invented, and the list is reproducible from the graph.",
        },
        {
          title: "Priced before it runs",
          body: "`enrich --estimate` prices a pass first, and the UI's button carries the same number. sgx's own 1,694 symbols took 21 seconds and about ten cents. It is incremental by body hash, so a second pass sends only what changed.",
        },
        {
          title: "A miss says it missed",
          body: "Concept matching is lexical and weighted by how many descriptions share a word. A question that matches nothing says so rather than guessing, and `--route` spends one model call to try again.",
        },
        {
          title: "A judgement, not ground truth",
          body: "Assignments are one model's opinion with its own confidence, reported as such. Recorded judgements in `.sgx/semantic.json` replace the model entirely, and are how the test suite and the end-to-end run work.",
        },
      ],
      panels: [terminal('sgx where "caching"'), terminal("sgx enrich --estimate")],
      caption: "None of those four say cache in their name.",
    },

    {
      kind: "tiles",
      id: "languages",
      title: "Deep where it can be",
      lede: "Nine languages get full symbol extraction with `calls`, `imports` and `tests` edges. Nine more get a compact structural outline, and their local imports, document links, resources and schema references still become edges where the target resolves.",
      tiles: [
        { short: "TS", name: "TypeScript", badge: "Deep" },
        { short: "JS", name: "JavaScript", badge: "Deep" },
        { short: "PY", name: "Python", badge: "Deep" },
        { short: "GO", name: "Go", badge: "Deep" },
        { short: "RS", name: "Rust", badge: "Deep" },
        { short: "C#", name: "C#", badge: "Deep" },
        { short: "JV", name: "Java", badge: "Deep" },
        { short: "PHP", name: "PHP", badge: "Deep" },
        { short: "RB", name: "Ruby", badge: "Deep" },
        { short: "SQL", name: "SQL", badge: "Outline" },
        { short: "LUA", name: "Lua", badge: "Outline" },
        { short: "RKT", name: "Racket", badge: "Outline" },
        { short: "MD", name: "Markdown", badge: "Outline" },
        { short: "JSN", name: "JSON", badge: "Outline" },
        { short: "YML", name: "YAML", badge: "Outline" },
        { short: "HTM", name: "HTML / HTMX", badge: "Outline" },
        { short: "CSS", name: "CSS", badge: "Outline" },
        { short: "GQL", name: "GraphQL", badge: "Outline" },
      ],
      footnote:
        "SQL is dialect-agnostic: `CREATE TABLE` becomes a table with a column per definition, and `REFERENCES`, `ALTER TABLE`, `FROM` and `JOIN` become ordinary references, so a foreign key has a blast radius like anything else. YAML scalars are indexed two levels deep, which is where `runs-on:` and `image:` live. Other files stay searchable by path and still count towards churn and co-change. Package-scoped flavors are detected separately — React, Next.js, Vite, Svelte, SvelteKit, FastAPI, GraphQL and HTMX.",
    },

    {
      kind: "split",
      id: "surfaces",
      title: "One graph, four ways in",
      lede: "The same answers reach a person and an agent: `sgx <command>`, `sgx mcp`, `sgx hook` and `sgx ui`. Nothing is a wrapper around the CLI — every surface opens the graph directly.",
      notes: [
        {
          title: "CLI",
          body: "Every command takes `--root` and `--json`, and the scope flags widen it past one repository. Read commands refresh the index first unless you pass `--no-refresh`.",
        },
        {
          title: "MCP server",
          body: "`sgx mcp` is a stdio server whose stdout carries only protocol messages. Fifteen tools, and `--schema-cost` measures what the tool list actually costs in the model's context before you pay for it.",
        },
        {
          title: "Agent hooks",
          body: "`SessionStart` emits the repo map at up to 1,500 estimated tokens plus open errors, and resets the ledger on a compaction. `PostToolUse` reindexes the written file and checks it against HEAD. Claude Code and Codex share the contract; fx and opencode, which have no command hooks, get the server and an `AGENTS.md` block that asks for the same two runs.",
        },
        {
          title: "Web UI",
          body: "`sgx ui` binds 127.0.0.1 only, indexes, watches and serves fourteen screens — search, symbols, files, a bounded graph, architecture and flow lenses, module matrix, hotspots, context, concepts, workspace, git and GitHub. Every page refetches on an SSE epoch event.",
        },
      ],
      panels: [terminal("sgx mcp --schema-cost")],
      caption: "Measured from the SDK's own tools/list response, not estimated from the source.",
    },

    {
      kind: "split",
      id: "sources",
      title: "Mirror what you depend on",
      lede: "A vendor's API reference or a sibling checkout is not in your tree, so nothing checks your code against it. `sgx source add <uri> --as <name> --covers '<glob>'` mirrors it into `.sgx/sources/`, indexes it with the ordinary pipeline, and gives it the same `covers:` edge a local document gets.",
      notes: [
        {
          title: "A mirrored page is ordinary graph content",
          body: "Its headings become symbols with handles, so `find`, `context` and `show` answer from it. A path or `file://` mirrors a file or a directory of text files; an `https://` URL serving Markdown or plain text is fetched with `ETag`; HTML and `git+https://` are refused by name rather than half-supported.",
        },
        {
          title: "The mirror is what everything reads",
          body: "`source add` and `source sync` are the only commands in sgx that touch the network. `check`, `context`, `find`, the MCP server and the hooks all read the mirror, so a source that is unreachable today still answers and a flaky CDN can never block an edit-time guard.",
        },
        {
          title: "`--ttl` marks, it does not schedule",
          body: "It marks a source `due`, and `sgx source sync --stale` fetches those and nothing else — an unchanged page is a conditional request answered `304`. `sgx watch --sync-sources` and `sgx init --claude --sync-sources` are the two ways to run it automatically, and neither is on by default.",
        },
        {
          title: "Then it governs code",
          body: "The manifest's `covers:` becomes a `documents` edge, so the vendor's reference goes stale against your billing code exactly as `docs/auth.md` would, and `check` says so. A mirrored file has no commits of its own, so its last fetch stands in for the timestamp.",
        },
      ],
      panels: [terminal("sgx source add ../vendor-docs --as vendor --covers 'src/billing/**' --ttl 7d"), terminal("sgx source show vendor")],
      caption: "The last line is the point: a vendor's page now governs billing code.",
    },

    {
      kind: "annotated",
      id: "telemetry",
      title: "See how agents use it",
      lede: "Every tool call is recorded in the repository's own `.sgx/graph.db` — which tool, with what arguments, how long it took, how many tokens came back, and what the agent called next. `SGX_USAGE=0` turns it off; nothing is ever sent anywhere.",
      block: terminal("sgx usage"),
      notes: [
        {
          title: "A finding is not a failure.",
          body: "`check` exits 1 because it found drift, `where` because there is no semantic layer yet. Those get their own column and stay out of the error rate, which is reserved for misuse, missing preconditions and crashes.",
        },
        {
          title: "`share` is what a tool costs the context.",
          body: "The tool's share of every token sgx returned in the window, next to `saved` — what the session ledger kept out of the response. It is the fastest way to see which tool is spending the agent's budget.",
        },
        {
          title: "`--trace` prints the calls themselves.",
          body: "Newest first, errors marked `!` and findings `~`, each carrying the arguments and the message the agent received. `--sessions`, `--since 24h`, `--tool`, `--surface mcp|cli` and `--json` filter the same records.",
        },
        {
          title: "The same numbers have a screen.",
          body: "`/usage` in the web UI draws calls over time, latency against tokens returned, what follows what, and a live trace. Retention is 50,000 calls, and `--clear` forgets everything.",
        },
      ],
    },

    {
      kind: "split",
      id: "improve",
      title: "Fix the instruction that allowed it",
      lede: "`sgx usage` cannot see what the agent did *instead* — an agent that never calls sgx looks perfect there. `sgx improve` reads the agent's own transcript beside the telemetry, ranks the workarounds by what they cost, and with `--apply` rewrites the guidance the next session is given.",
      notes: [
        {
          title: "Displaced, with the price attached",
          body: "Every `grep -rn` and whole-file `cat` the transcript records, joined to the tool that answers the same question and what each one costs a call. The report names the commands, so the accusation is checkable.",
        },
        {
          title: "Only when the claim holds",
          body: "A call counts as displaced only when sgx indexes the file and has a tool for the question. A grep outside the repository, a read of something nothing indexed, a `| grep` over another command's output: all left alone, because a wrong accusation teaches an agent to distrust the report.",
        },
        {
          title: "`--apply` writes one generated block",
          body: "`.sgx/instructions.md`, regenerated in full each time and capped at 1,200 characters. Two readers pick it up, both already places an agent is told about sgx: the MCP server appends it to its `instructions`, and `sgx hook session-start` prints it under the repo map.",
        },
        {
          title: "Nothing read leaves the machine",
          body: "Transcripts are read, never written. `--no-transcripts` runs on telemetry alone, `--since 24h|7d` narrows the window, and `--json` emits the ranking.",
        },
      ],
      panels: [terminal("sgx improve"), snippet("generated by `sgx improve --apply`", ".sgx/instructions.md")],
      caption: "The block the next session reads, written from the run above it.",
    },

    {
      kind: "split",
      id: "workspace",
      title: "One repository, or everything",
      lede: "Repositories group into projects and projects into workspaces, and `--repo`, `--project`, `--workspace` or `--all` widens any command across them. Each repository still keeps its own graph and still works entirely on its own — the registry above them is one SQLite file holding no symbols. Delete it and nothing breaks.",
      notes: [
        {
          title: "Scope is a flag",
          body: "`--repo`, `--project`, `--workspace` and `--all` widen a command. With no flag the ordinary single-repository path runs, unchanged. `sgx repo scan` registers every checkout under a directory.",
        },
        {
          title: "Federated, not joined",
          body: "No query crosses SQLite files. `find` merges by score, `hotspots` and `changes` by score and epoch, and `context` splits the budget by how well each repository probes against the task, so an unrelated one costs a header and nothing more.",
        },
        {
          title: "Links are package names",
          body: "A repository publishes the names in its manifests and consumes the imports that resolved to nothing inside it. Matching is exact: `@acme/ui` matches `@acme/ui/button` and never `@acme/ui-kit`. sgx says which repository imports the package, never which symbol resolves where.",
        },
        {
          title: "Downstream is the point",
          body: "`impact --all` adds the repositories a change reaches past its own boundary, and `where --all --shared` lists the concepts two repositories share — which is the relationship an import graph cannot see.",
        },
      ],
      panels: [terminal("sgx workspace show")],
      caption: "Two repositories in one project, with the cross-repo import between them.",
    },

    {
      kind: "measured",
      id: "speed",
      title: "Fast enough for the loop",
      lede: "A deterministic corpus of 2,000 source files and 100,000 lines, TypeScript, Python and Go, with cross-file calls and 160 test files. A CI run with `--check` exits nonzero if any latency reaches twice its target.",
      block: snippet("cold index:", "benchmark"),
      stats: [
        { label: "Cold index, 2,000 files", from: /^cold index: ([\d.]+ ms)/m },
        { label: "No-op refresh, p50", from: /^no-op refresh: ([\d.]+ ms)/m },
        { label: "Context pack at 4k, p50", from: /^context 4k: ([\d.]+ ms)/m },
        { label: "Post-edit hook, start to exit", from: /^post-edit hook process start → exit: ([\d.]+ ms)/m },
        { label: "Outlines against full files, 2,000 files", from: /outlines \(entire corpus\): \d+ → \d+ bytes · saved \d+ bytes \(([\d.]+%)\)/ },
        { label: "A replayed session ledger", from: /without vs with ledger: \d+ → \d+ bytes · saved \d+ bytes \(([\d.]+%)\)/ },
      ],
      footnote:
        "Token counts are estimates at roughly four characters per token. The two savings above are bytes on this corpus; the third comparison is not a saving, and the page says so: the 4k context pack is 3.7% **larger** than naively reading the caller files, because it reaches related context those files do not. CI records these numbers on a shared runner but does not gate on them — the targets are wall-clock on hardware we control.",
    },

    {
      kind: "columns",
      id: "trust",
      title: "What holds, and what does not",
      lede: "Two things leave the machine and nothing else does: the GitHub sync, and `sgx enrich` with `where --route`. Both are explicit, both stop at `SGX_OFFLINE=1`, and both replay from recorded files in the test suite. The columns below are the same list the boundaries section keeps.",
      columns: [
        {
          heading: "Holds",
          items: [
            "Graph, analysis and UI are local",
            "The UI binds 127.0.0.1 only",
            "`SGX_OFFLINE=1` stops both network paths",
            "No home-directory Claude config is written",
            "GitHub tokens are never stored, logged or printed",
            "The only header sgx sends is `User-Agent: sgx`",
            "Request paths cannot escape the repository",
            "Notes render as text",
            "`context` output is deterministic",
            "Tests and the e2e run use recorded fixtures",
          ],
        },
        {
          heading: "A judgement",
          items: [
            "Edges are syntactic, with explicit confidence",
            "`tests` edges are three-hop reachability",
            "Concept assignments are one model's opinion",
            "Cross-repo links are package-name matches",
            "Token counts are ~4-characters estimates",
          ],
        },
        {
          heading: "Not in v0.1",
          items: [
            "Type-accurate LSP/SCIP resolution",
            "External-package nodes",
            "Embeddings",
            "Hosted or team servers",
            "UI authentication",
            "A session-ledger retention policy",
          ],
        },
      ],
      link: { text: "Read the boundaries, including where the spec still disagrees with the code", href: "reference#boundaries-and-spec-reconciliation" },
    },

    {
      kind: "questions",
      id: "questions",
      title: "Before you index anything",
      questions: [
        {
          title: "Does anything leave my machine?",
          body: "Only the GitHub sync and `sgx enrich` (including `where --route`). Never during indexing, watching, the post-edit hook, `check` or `context`. `SGX_OFFLINE=1` stops both and answers GitHub reads from the cache.",
        },
        {
          title: "Do I need an API key?",
          body: "Not to index, search, outline, pack context, check or run the UI. `enrich` and `where --route` need `$SGX_TYPESAFE_API_KEY`. GitHub reads take the first of `$SGX_GITHUB_TOKEN`, `$GITHUB_TOKEN`, `$GH_TOKEN` or `gh auth token`, so if you already use `gh` there is nothing to configure.",
        },
        {
          title: "What does it write into my repository?",
          body: "`.sgx/graph.db` and `.sgx/.gitignore`. It does not edit your root `.gitignore`. `--claude` merges `.mcp.json` and `.claude/settings.json`, adding only missing sgx entries and rejecting any configuration path that resolves outside the repository.",
        },
        {
          title: "Is this a type-checked call graph?",
          body: "No. Resolution is syntactic and every edge carries a confidence; inferred relationships print `~`. False positives and negatives remain possible. `sgx enrich --edges` asks the model about the edges the graph already admits it is guessing at, and stores the verdicts by handle so they survive re-indexing.",
        },
        {
          title: "What happens when the budget runs out?",
          body: "The strongest seeds get source, the rest get lines, and the footer names what was dropped with its score and the command to expand it. Nothing is silently truncated, and the same inputs pack the same way twice.",
        },
        {
          title: "Does it work across repositories?",
          body: "`index`, `find`, `stats`, `hotspots`, `changes`, `impact`, `context` and `ui` federate over a project, a workspace or `--all`. Every other command says it works on one repository at a time rather than quietly answering for one.",
        },
        {
          title: "What happens when I rename something?",
          body: "A rename or a move creates a new handle; history belongs to the path it was made under, because git history is mined without following renames. Notes anchored to a symbol go stale after a body edit and say so.",
        },
      ],
    },

    {
      kind: "start",
      id: "start",
      title: "Install, index, ask",
      lede: "Run `bunx sgx.sh init --global` once to wire your agents for every repository, or `bunx sgx.sh init --claude` to index and wire one. There is nothing to install first; it needs Bun 1.4+ and git.",
      panels: [snippet("bunx sgx.sh init --global", "Install and index"), terminal("sgx stats")],
      notes: [
        {
          title: "Pick your agent",
          body: "`sgx init` takes `--claude`, `--codex`, `--fx` or `--opencode`, alone or together, and `--global` wires the agents themselves once for every repository. Existing servers, hooks and instructions are kept.",
        },
        {
          title: "It is one file",
          body: "`init` writes `.sgx/graph.db` and `.sgx/.gitignore` and leaves your root `.gitignore` alone. Delete `.sgx/` and the repository is as you found it.",
        },
      ],
    },
  ],

  footer: {
    credit:
      "Built by linesofcode, who also writes [Jev](https://typesafe.sh) and a shelf of open source libraries. sgx is the tool they wanted while working beside coding agents all day: one index, asked in symbols, answering the same way to a person and to a model.",
    columns: [
      {
        heading: "sgx",
        links: [
          { label: "Home", href: "index.html" },
          { label: "Docs", href: "reference" },
          { label: "Source", href: "repo" },
        ],
      },
      {
        heading: "For agents",
        links: [
          { label: "llms.txt", href: "llms.txt" },
          { label: "AGENTS.md", href: "AGENTS.md" },
          { label: "This page as Markdown", href: "index.md" },
        ],
      },
      {
        heading: "Community",
        links: [
          { label: "linesofcode.dev", href: "https://linesofcode.dev" },
          { label: "X", href: "https://x.com/linesofcode" },
          { label: "GitHub", href: "repo" },
          { label: "LinkedIn", href: "https://www.linkedin.com/in/tim-mikeladze" },
          { label: "Discord", href: "https://discord.com/users/linesofcode" },
        ],
      },
    ],
    copyright: "© 2026 linesofcode",
  },

  reference: {
    title: "The documentation, unabridged",
    lede: "The landing page argues a case. This is the README itself — every command, every flag and every captured run, in the order the repository keeps them.",
  },
};
