/**
 * The landing page's composition: what it says, in what order, and which of the README's captured
 * examples each block shows.
 *
 * Headlines and prose are landing-page copy and live here. Examples never do: `terminal()` and
 * `snippet()` are references that `renderPage` resolves against `README.md` and throws on if the
 * block has gone. So every command on the page is one that was really run, and editing a README
 * example breaks the build instead of leaving the page stale. Languages come from `LANGUAGE_META`,
 * so the index section lists what the parser reads. See `docs/landing-page.md`.
 */

import { LANGUAGE_META } from "../src/parse/language-meta.ts";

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

/** Diagram hues. A box, its arrow and its label share one; note kinds keep a fixed one. */
export type Tone = "blue" | "violet" | "teal" | "amber" | "pink" | "green";

export type Icon = "people" | "store" | "agent" | "review" | "question" | "merge";

export interface Note {
  title: string;
  body: string;
  tone?: Tone;
}

export interface Tile {
  /** Two to four characters for the tile. */
  short: string;
  name: string;
  badge?: string;
}

/** A screenshot in `site/screens/`, written by `scripts/site-screens.ts`. */
export interface Shot {
  /** File name in `site/screens/`, without the extension. */
  src: string;
  alt: string;
  caption: string;
}

/** One box in a flow diagram. `edge` labels the arrow to the next box. */
export interface Stage {
  title: string;
  items: string[];
  edge?: string;
  icon?: Icon;
  /** Draw the items as parallel lanes, one hue each, for a box that does several things at once. */
  lanes?: boolean;
}

/**
 * A benchmark figure. `value` and `against` are printed as written and must appear verbatim in the
 * README or docs/v2/agents.md; the test checks.
 */
export interface Figure {
  value: string;
  against: string;
  label: string;
}

/**
 * A capability section is an H2, one to three sentences on what the reader gets, and the real
 * artefact below. There is no eyebrow above the H2: the heading is the label.
 */
export type Section =
  | { kind: "steps"; id: string; title: string; lede: string; steps: (Note & { command: string })[] }
  | { kind: "split"; id: string; title: string; lede: string; notes: Note[]; panels: Ref[]; caption?: string; shot?: Shot }
  | { kind: "cards"; id: string; title: string; lede: string; cards: (Note & { block: Ref })[]; shot?: Shot }
  | { kind: "annotated"; id: string; title: string; lede: string; block: Ref; notes: Note[]; shot?: Shot }
  | { kind: "tiles"; id: string; title: string; lede: string; tiles: Tile[]; footnote: string; notes?: Note[]; panels?: Ref[] }
  | { kind: "measured"; id: string; title: string; lede: string; block: Ref; stats: Stat[]; footnote: string }
  | { kind: "columns"; id: string; title: string; lede: string; columns: { heading: string; items: string[] }[]; link: { text: string; href: string } }
  | { kind: "questions"; id: string; title: string; questions: Note[] }
  | { kind: "start"; id: string; title: string; lede: string; panels: Ref[]; notes: Note[] }
  /** A labelled box-and-arrow diagram, then optional notes and examples beside each other. */
  | { kind: "flow"; id: string; title: string; lede: string; stages: Stage[]; loop?: string; caption: string; notes?: Note[]; panels?: Ref[] }
  | { kind: "figures"; id: string; title: string; lede: string; figures: Figure[]; footnote: string }
  /**
   * One symbol and what the graph links to it, drawn from the README block `block`: every group
   * label and item must appear in that block, so the diagram is the command's real output.
   */
  | { kind: "graph"; id: string; title: string; lede: string; center: { name: string; detail: string }; groups: { label: string; items: string[] }[]; block: Ref; caption: string; shot?: Shot }
  | { kind: "shot"; id: string; title: string; lede: string; notes: Note[]; shot: Shot };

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
  tagline: "Local · Claude Code and Codex · notes in git",
  origin: "https://sgx.sh",

  social: [
    { label: "TimMikeladze/sgx on GitHub", href: "repo", icon: "github", where: ["header", "footer"] },
    { label: "linesofcode on X", href: "https://x.com/linesofcode", icon: "x", where: ["header", "footer"] },
    { label: "tim-mikeladze on LinkedIn", href: "https://www.linkedin.com/in/tim-mikeladze", icon: "linkedin", where: ["header", "footer"] },
    { label: "linesofcode on Discord", href: "https://discord.com/users/linesofcode", icon: "discord", where: ["footer"] },
  ],

  nav: [
    { text: "Memory", href: "#memory" },
    { text: "Search", href: "#search" },
    { text: "Graph", href: "#graph" },
    { text: "Review", href: "#review" },
  ],

  hero: {
    headline: "Project memory for your coding agents",
    lede: "sgx gives Claude Code and Codex your project's memory: the decisions, rules and gotchas your team writes down, and a [tree-sitter](https://tree-sitter.github.io/tree-sitter/) index of the code. The agent gets the part it needs when it reads your prompt or opens a file. A web UI shows you what each agent did and what waits on you.",
    install: "bunx sgx.sh init --claude",
    primary: { text: "Documentation", href: "reference", icon: "book" },
    agents: [
      { label: "llms.txt: this page as Markdown, for a model", href: "llms.txt" },
      { label: "AGENTS.md: install, the tools and what to get right", href: "AGENTS.md" },
      { label: "Copy page as Markdown", href: "index.md", copy: true },
    ],
  },

  sections: [
    {
      kind: "flow",
      id: "how",
      title: "How sgx works",
      lede: "Run `bunx sgx.sh init --claude` once. After that sgx works inside the agent's ordinary tool calls, so nobody has to remember to use it.",
      stages: [
        { title: "You and your agents", icon: "people", items: ["Write down a decision, rule, gotcha, concept or question", "Work in Claude Code or Codex as usual"], edge: "notes in git, transcripts on disk" },
        { title: "sgx", icon: "store", items: ["Keeps notes in `.sgx/notes/`", "Indexes the code and its git history", "Reads what each agent session did"], edge: "hooks add context" },
        { title: "The agent", icon: "agent", items: ["Gets the code a prompt asks about", "Gets a file's notes when it opens the file", "Gets the best matches when it greps"], edge: "a change to review" },
        { title: "You", icon: "review", items: ["See what the change reaches and which tests ran", "Accept or reject the notes agents proposed"] },
      ],
      loop: "Accepted notes reach the next agent that opens that code.",
      caption: "Each arrow is labelled with what passes along it. Nothing leaves your machine unless you run a command that says so.",
    },

    {
      kind: "figures",
      id: "results",
      title: "Fewer searches, fewer tokens",
      lede: "We ran Claude Code and Codex on the same tasks with and without sgx, in copies of the test fixture and on Vite. With sgx, the answer was usually in the agent's context before it made a tool call.",
      figures: [
        { value: "0.75", against: "2.5", label: "tool calls per question for Claude Code" },
        { value: "33,000", against: "92,000", label: "input tokens per question for Codex" },
        { value: "5.5 s", against: "7.7 s", label: "to answer a question, Claude Code" },
        { value: "3 of 3", against: "0 of 3", label: "Codex runs that found a decision written only in a note" },
      ],
      footnote: "Three runs per task on 2026-12-05, Claude Code `sonnet` and Codex `gpt-6.2-sol`. A rename cost more with sgx on both agents, because the prompt carries every line with the old name. Every run is in [What an agent sees](reference.html#what-an-agent-sees).",
    },

    {
      kind: "split",
      id: "memory",
      title: "Memory your team writes down",
      lede: "When you or an agent learn why the code is the way it is, write it down with one command. The note is a Markdown file committed next to the code, and the next agent that opens that code reads it.",
      notes: [
        { title: "Decision", tone: "blue", body: "Why the code is the way it is. *Don't retry store.set inside login: a retry once created two sessions.*" },
        { title: "Rule", tone: "green", body: "Something that must stay true. *login rejects a user with no password.*" },
        { title: "Gotcha", tone: "amber", body: "A trap the code doesn't warn you about. *store.clear drops every session, not one.*" },
        { title: "Concept", tone: "violet", body: "What a part of the code is for. *src/auth: login, logout and the session store.*" },
        { title: "Question", tone: "pink", body: "Something only a person can decide. *Should tokens expire?* Answering it turns it into a decision." },
      ],
      panels: [
        terminal("sgx note decision \"Don't retry store.set inside login\" --on src/auth/login.ts#login --body \"A retry once created two sessions for one login. Callers retry the whole login instead.\""),
        snippet("kind: decision", "The note"),
        snippet("sgx notes for src/auth/login.ts:", "What the agent sees"),
      ],
      caption: "Write the note, commit the file, and the hook hands it to the agent the first time it reads `src/auth/login.ts` in a session.",
    },

    {
      kind: "shot",
      id: "decisions",
      title: "Agents propose, people decide",
      lede: "A note an agent writes waits for a person. Memory in `sgx ui` is a review queue: accept, reject or edit each note, and answer the questions agents asked instead of guessing.",
      notes: [
        { title: "Answers become decisions", body: "`sgx answer <slug> \"<choice>\"`, or the Decide box, turns a question into an accepted decision the next agent reads." },
        { title: "Notes notice when their code changes", body: "Each note pins the body hash of the code it is about. When that code changes, briefs and reviews say the note needs a second look, and `sgx reanchor` follows a renamed function." },
        { title: "Reviewed like code", body: "Notes are files, so they go through the same pull request as the change they explain, and `git log` is their history." },
        { title: "Gaps are listed", body: "`sgx gaps` names busy parts of the code with no decision, rule or gotcha yet." },
      ],
      shot: { src: "memory", alt: "The Memory page of sgx ui: a question an agent asked, with a field to decide it, the code it is anchored to and the text agents receive", caption: "Memory: the open question, the code it is about and exactly what agents receive." },
    },

    {
      kind: "split",
      id: "prompt",
      title: "Answers before the agent searches",
      lede: "When you ask the agent for something, sgx looks it up in the index first and adds the code that answers it to the prompt. The agent can start the work instead of hunting for the code.",
      notes: [
        { title: "Named code comes with its uses", body: "Ask to rename `formatName` and the agent gets the function and every line that uses it, and learns that `formatPerson` isn't taken." },
        { title: "Described code is found too", body: "Describe what the code does instead of naming it, and the code that matches comes along, even when it uses none of your words." },
        { title: "Quiet when there is nothing to find", body: "`continue` or `run the tests and commit` adds nothing. The added text is capped at 5,000 characters, and `SGX_PROMPT_CONTEXT=0` turns it off." },
      ],
      panels: [snippet("formatPerson: appears nowhere yet", "What the agent sees")],
      caption: "What the `UserPromptSubmit` hook added to a rename request in the test fixture.",
    },

    {
      kind: "flow",
      id: "search",
      title: "Search by what code does",
      lede: "Ask in your own words and sgx finds the function, even when it uses none of them. `sgx find` gives you the top five, and when an agent greps with guessed words the hook adds the best matches to its search.",
      stages: [
        { title: "Your question", icon: "question", items: ["\"where is the session saved after login\""], edge: "searched four ways" },
        { title: "Four kinds of match", lanes: true, items: ["An exact function or class name", "Keywords in names, doc comments and code", "The words code uses: `two days` also looks for `86_400_000`", "Meaning, from a 23 MB model on your machine"], edge: "merged by rank" },
        { title: "The top five", icon: "merge", items: ["File and line, signature and the lines that matched", "How many callers, and the notes on it"] },
      ],
      caption: "An exact name wins outright; the other three lists are merged by reciprocal rank fusion.",
      panels: [terminal("sgx find \"where is the session saved after login\" --limit 2"), snippet("sgx index, best matches for", "What the search hook adds")],
      notes: [
        { title: "Local", body: "The embedding model (`snowflake-arctic-embed-xs`) downloads once and is checked by sha256. After that, search never touches the network." },
        { title: "Works without it", body: "Without the model `find` uses keywords. On a fresh set of 20 requests the prompt context carried the answer 16 times either way." },
      ],
    },

    {
      kind: "graph",
      id: "graph",
      title: "A map of your code",
      lede: "sgx links every function to the code that calls it, the tests that reach it, the notes on it and the commits and people that changed it. `sgx graph` prints it, and Explore in the web UI draws it.",
      center: { name: "login", detail: "function in login.ts:17" },
      groups: [
        { label: "Called by", items: ["main", "testLogin"] },
        { label: "Calls", items: ["validate", "formatName"] },
        { label: "Tests that reach it", items: ["tests/login.ts"] },
        { label: "Notes about it", items: ["Don't retry store.set inside login"] },
        { label: "Commits that changed its file", items: ["auth tweak 3", "initial import"] },
        { label: "People who changed its file", items: ["Test Author"] },
      ],
      block: terminal("sgx graph src/auth/login.ts#login"),
      caption: "The neighbourhood of `login` in the test fixture, as `sgx graph` prints it. `--mermaid` writes the same as a flowchart for a doc or a pull request.",
      shot: { src: "code", alt: "Explore in sgx ui: src/auth/login.ts with its notes shown above the code they are anchored to, and its tests, imports, sessions and commits listed beside it", caption: "Explore: notes sit above the code they are about; callers, tests, sessions and commits are listed beside it." },
    },

    {
      kind: "tiles",
      id: "index",
      title: "Indexed on your machine",
      lede: "sgx reads your code with tree-sitter into functions, classes and the calls and imports between them, and keeps the index in a SQLite file inside `.git/`. After the first run it only re-reads files that changed.",
      tiles: Object.values(LANGUAGE_META).map((l) => ({ short: l.shortLabel, name: l.label })),
      footnote: "Embedding this repository (1,700 symbols) takes about 9 seconds and Vite (6,000) about 15. Every command refreshes the index first if it has to; the web UI and the MCP server keep it current in the background.",
      notes: [
        { title: "Body hashes", body: "Every symbol gets a hash of its body. Notes pin it, so sgx can tell when the code under a note changed." },
        { title: "Callers you can trust", body: "Calls are resolved through imports and scope, each with a confidence. Briefs and reviews count only the confident ones." },
      ],
      panels: [terminal("sgx symbols src/auth/login.ts")],
    },

    {
      kind: "cards",
      id: "ask",
      title: "Ask how, where and why",
      lede: "The same answers reach you at the terminal or in the browser and reach the agent through the shell or MCP. Each answer says where it came from.",
      cards: [
        { title: "How and where", block: terminal("sgx ask \"how does a note reach an agent\""), body: "From notes, code, git history, reviews and earlier agent sessions. `--explain` has Claude write a short answer that cites them." },
        { title: "Before changing a file", block: terminal("sgx brief src/auth/login.ts"), body: "The notes, the owners, the callers outside the file and the tests that reach it." },
        { title: "Everything written down", block: terminal("sgx notes"), body: "Every note with its kind and status. `--changed` lists the ones whose code moved since." },
      ],
      shot: { src: "ask", alt: "The Ask page of sgx ui answering how login stores sessions from notes, areas of the code and the code itself, next to the text an agent receives", caption: "Ask: the answer from notes, the map and the code, next to the text an agent gets for the same question." },
    },

    {
      kind: "annotated",
      id: "review",
      title: "Review against what the team knows",
      lede: "Before a change merges, `sgx review` shows what it reaches, which tests ran after the last edit and which notes it touches. `--pr` prints it for a pull request.",
      block: terminal("sgx review"),
      notes: [
        { title: "Reach is callers you can trust.", body: "Only calls resolved through imports and scope count, so the list is short and every line is real." },
        { title: "A test ran when its output says it passed.", body: "sgx reads the agent's transcript: the run has to come after the last edit, and a run of zero tests is not a pass." },
        { title: "A note whose code changed asks to be confirmed.", body: "The decision on `login` is flagged because `login` changed under it." },
      ],
      shot: { src: "review", alt: "The Review page of sgx ui: the change, the areas it reaches, the tests missing and the notes added, with Accept and Reject buttons", caption: "Review: where the change reaches, what still needs a test, and the notes agents added, ready to accept." },
    },

    {
      kind: "split",
      id: "sessions",
      title: "What each agent did",
      lede: "sgx reads the transcripts Claude Code and Codex already write, so you can see what each agent was asked, what it changed and whether its tests passed. Nothing has to be logged for it.",
      notes: [
        { title: "Hand work on", body: "`sgx handoff <session>` writes a session as Markdown the next agent or person can start from." },
        { title: "The week", body: "`sgx digest --days 7`: sessions per agent, the busiest areas, notes added and the questions waiting on a person." },
        { title: "Teammates' agents", body: "`sgx relay join` shares session summaries between clones, never code. An agent about to edit a file a teammate's agent is editing is told whose." },
      ],
      panels: [terminal("sgx handoff c0ffee00"), terminal("sgx digest --days 3650")],
      caption: "A Claude Code session in the test fixture as a handoff, and the fixture's history as a digest.",
      shot: { src: "agents", alt: "The Agents page of sgx ui: a Claude Code session with what it was asked, the file it edited, the test it ran and that the test passed after the last edit", caption: "Agents: one session, what it edited and whether a test passed after the last edit." },
    },

    {
      kind: "shot",
      id: "ui",
      title: "The whole project on one page",
      lede: "`sgx ui` opens a local web app on your project. The first screen says what the code is, what is written down about it, what waits on you and what the agents are doing now.",
      notes: [
        { title: "Explore", body: "A map of the code's areas and how they import each other, then any file with its notes, callers and history." },
        { title: "Memory", body: "The review queue for notes and the library of everything written down." },
        { title: "Agents", body: "Every session, and what each hook would hand an agent right now." },
        { title: "Review", body: "The current change, ready to copy into a pull request." },
        { title: "Several projects", body: "One server holds every repository you open; switch from the top bar." },
      ],
      shot: { src: "project", alt: "The Explore page of sgx ui: the project's description, how many notes are written down, a map of the code's areas, questions waiting on a person and the agent working now", caption: "Explore opens on the project: notes, the map of its areas, what needs you and what the agents are doing." },
    },

    {
      kind: "questions",
      id: "questions",
      title: "Before you wire anything",
      questions: [
        { title: "Does anything leave my machine?", body: "Only when you ask: `ask --explain` and `distill` send what sgx found to the `claude` CLI, `sgx github sync` reads GitHub, a relay you joined gets session summaries, and the embedding model downloads once." },
        { title: "What does it write into my repository?", body: "`.sgx/notes/` and `.sgx/reviews/`, committed; caches in `.sgx/` that `.sgx/.gitignore` keeps out of git; the hook and MCP entries in `.claude/settings.json`, `.mcp.json` and `.codex/config.toml`, or `opencode.json` and an `AGENTS.md` block for opencode. The index lives in `.git/sgx/graph.db`. `sgx eject` removes the entries and nothing else." },
        { title: "Why not put the notes in CLAUDE.md?", body: "Every note then rides on every turn: with 20 notes it cost about 1.9 times as much per run in the October benchmark. The hook sends only the notes for files the agent opens." },
        { title: "Which agents does it work with?", body: "Claude Code and Codex get the hooks and the MCP server (Codex once the project is trusted). opencode gets the MCP server and a notes plugin." },
        { title: "What doesn't work yet?", body: "Edits made through `sed` or heredocs aren't recorded as an agent's edits, `ask` matches words rather than meaning, and the opencode plugin hasn't run in a live opencode session. The rest is under [Limitations](reference.html#limitations)." },
      ],
    },

    {
      kind: "start",
      id: "start",
      title: "Install and start",
      lede: "Run `bunx sgx.sh init --claude` in a repository; it needs Bun 1.4+ and git. Every command indexes first, and the first `sgx index` downloads the 23 MB embedding model.",
      panels: [snippet("bunx sgx.sh init --claude", "Install and start")],
      notes: [
        { title: "Pick your agent", body: "`sgx init` takes `--claude`, `--codex` or `--opencode`, alone or together." },
        { title: "Take it back out", body: "`sgx eject` removes the hooks, MCP entries and the AGENTS.md block. Notes stay." },
      ],
    },
  ],

  footer: {
    credit: "Built by linesofcode, who also writes [Jev](https://typesafe.sh) and a shelf of open source libraries.",
    columns: [
      { heading: "sgx", links: [{ label: "Home", href: "index.html" }, { label: "Docs", href: "reference" }, { label: "Source", href: "repo" }] },
      { heading: "For agents", links: [{ label: "llms.txt", href: "llms.txt" }, { label: "AGENTS.md", href: "AGENTS.md" }, { label: "This page as Markdown", href: "index.md" }] },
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
    title: "The documentation",
    lede: "The README, rendered: every command and every captured run, in the order the repository keeps them.",
  },
};
