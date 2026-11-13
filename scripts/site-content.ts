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
  tagline: "Local · Markdown notes in git · hooks, MCP, CLI and a web UI",
  origin: "https://sgx.sh",

  social: [
    { label: "TimMikeladze/sgx on GitHub", href: "repo", icon: "github", where: ["header", "footer"] },
    { label: "linesofcode on X", href: "https://x.com/linesofcode", icon: "x", where: ["header", "footer"] },
    { label: "tim-mikeladze on LinkedIn", href: "https://www.linkedin.com/in/tim-mikeladze", icon: "linkedin", where: ["header", "footer"] },
    { label: "linesofcode on Discord", href: "https://discord.com/users/linesofcode", icon: "discord", where: ["footer"] },
  ],

  nav: [
    { text: "Usage", href: "#usage" },
    { text: "Notes", href: "#notes" },
    { text: "Review", href: "#review" },
  ],

  hero: {
    headline: "Notes your coding agent reads before it edits",
    lede: "sgx keeps a team's decisions, rules and gotchas as Markdown notes anchored to the code, and hands an agent the ones for a file when it opens it. Built on [tree-sitter](https://tree-sitter.github.io/tree-sitter/) and SQLite, it also reads what each agent did from its own transcripts and checks a change against the notes, callers and tests it touches.",
    install: "bunx sgx.sh init --claude",
    primary: { text: "Documentation", href: "reference", icon: "book" },
    agents: [
      { label: "llms.txt — the whole page as Markdown, for a model", href: "llms.txt" },
      { label: "AGENTS.md — install, the tools, and what to get right", href: "AGENTS.md" },
      { label: "Copy page as Markdown", href: "index.md", copy: true },
    ],
  },

  sections: [
    {
      kind: "steps",
      id: "usage",
      title: "Write it, read it, check it",
      lede: "Run `bunx sgx.sh init --claude` once in a repository. These three commands are then what you, and the agent through its hooks and tools, use every day.",
      steps: [
        {
          title: "Write down what the code doesn't say",
          command: "sgx note decision \"Don't retry store.set inside login\" --on src/auth/login.ts#login --body \"A retry once created two sessions for one login. Callers retry the whole login instead.\"",
          body: "A decision, a rule, a gotcha, a concept or a question for a person, anchored to the symbols it is about and committed with the code in `.sgx/notes/`.",
        },
        {
          title: "Read it back before changing the file",
          command: "sgx brief src/auth/login.ts",
          body: "Notes, owners, callers outside the file and the tests that reach it. An agent gets the notes without asking: the hook adds them when it opens the file.",
        },
        {
          title: "Check the change against it",
          command: "sgx review",
          body: "What the change reaches, which tests ran after the last edit, and the notes whose code it touched. `sgx ui` shows the same, with every agent session beside it.",
        },
      ],
    },

    {
      kind: "split",
      id: "notes",
      title: "Notes arrive with the file",
      lede: "The `PreToolUse` hook adds a file's notes to the agent's context the first time it reads or edits the file in a session. Nothing is pasted into every turn, so a hundred notes cost what the notes for the open files cost.",
      notes: [
        {
          title: "It is a file in the repository",
          body: "Front matter for kind, status and anchors, Markdown for the why. It is reviewed in a pull request like the code it governs, and `git log` is its history.",
        },
        {
          title: "It knows when its code moved",
          body: "Each anchor carries the symbol's body hash. When the code under a note changes, the note says so in briefs and reviews, and a moved symbol can be followed with `sgx reanchor`.",
        },
        {
          title: "An agent proposes, a person decides",
          body: "A note an agent writes starts `proposed`. Questions wait on a person; `sgx answer` turns one into an accepted decision, and Now lists them under Needs you.",
        },
        {
          title: "Measured",
          body: "On two tasks whose answer was only in a note, Claude Code without sgx passed 0 of 12 runs and with the hooks 12 of 12, at the same cost per run.",
        },
      ],
      panels: [snippet("kind: decision", "The note"), snippet("sgx notes for src/auth/login.ts:", "What the agent sees")],
      caption: "Top: a note in `.sgx/notes/`. Bottom: what the hook added when the agent read the file.",
    },

    {
      kind: "cards",
      id: "ask",
      title: "Ask how, where and why",
      lede: "The same answers reach a person and an agent: `sgx <command>`, the MCP tools `ask`, `brief`, `graph`, `review` and `note`, and the web UI. Each answer says where it came from.",
      cards: [
        {
          title: "How and where",
          block: terminal("sgx ask \"how does a note reach an agent\""),
          body: "`ask` searches the notes, the areas of the code, the code, git history, saved reviews and earlier agent sessions. `--explain` has Claude write a short answer that cites them.",
        },
        {
          title: "Before changing a file",
          block: terminal("sgx brief src/auth/login.ts"),
          body: "Notes, owners, callers outside the file and the tests that reach it. Callers come from import-bound edges only, so a name that matches elsewhere doesn't count.",
        },
        {
          title: "Everything connected to it",
          block: terminal("sgx graph src/auth/login.ts#login"),
          body: "Callers, tests, notes, the commits that changed it, the people and agents who made them, reviews and pull requests. `--mermaid` prints it as a flowchart.",
        },
      ],
    },

    {
      kind: "annotated",
      id: "review",
      title: "Review against what the team knows",
      lede: "`sgx review` reads the working tree against the merge-base of the default branch and says what it reaches, which tests ran after the last edit, and which notes it touches.",
      block: terminal("sgx review"),
      notes: [
        {
          title: "Reach is callers you can trust.",
          body: "Only import-bound and same-scope edges count, so the list is short and every line is real.",
        },
        {
          title: "A test ran when its output says it passed.",
          body: "sgx reads the agent's own transcript: the run has to come after the last edit, and a run piped into `tail` is judged by its summary, not the pipe's exit code.",
        },
        {
          title: "A note whose code changed asks to be confirmed.",
          body: "The decision anchored to `login` is flagged because `login` changed under it.",
        },
        {
          title: "It travels.",
          body: "`--pr` prints Markdown for a pull request; `--save` writes the packet to `.sgx/reviews/` with a verdict, and the graph shows it on every file it covered.",
        },
      ],
    },

    {
      kind: "split",
      id: "sessions",
      title: "What each agent did",
      lede: "sgx reads the session files Claude Code and Codex already write (`~/.claude/projects`, `~/.codex/sessions`): what was asked, the files edited, the commands run and whether a test passed after the last edit. Nothing has to be logged for it.",
      notes: [
        {
          title: "Hand work to the next agent",
          body: "`sgx handoff <session>` writes a session as Markdown another agent or person can start from: what was asked, what changed, the checks, the notes on those files and where it ended.",
        },
        {
          title: "The week, in one page",
          body: "`sgx digest --days 7`: sessions per agent, commits and how many an agent co-authored, the busiest areas, notes added, open questions and notes whose code changed.",
        },
        {
          title: "Where notes are missing",
          body: "`sgx gaps` lists the busy areas with no decision, rule or gotcha. `sgx distill <session>` drafts up to three proposed notes from a finished session.",
        },
        {
          title: "Teammates' agents",
          body: "`sgx relay serve` and `relay join` share session summaries between clones, no code, so an agent opening a file a teammate's agent is editing is told whose and on which branch.",
        },
      ],
      panels: [terminal("sgx handoff c0ffee00")],
      caption: "A Claude Code session in the test fixture, as a handoff.",
    },

    {
      kind: "columns",
      id: "trust",
      title: "What holds, and what does not",
      lede: "The index, the notes, the sessions and the UI are on your machine. Four things reach further, each only when you run it: `ask --explain` and `distill` call the `claude` CLI, `github sync` reads GitHub, and the relay you join gets session summaries.",
      columns: [
        {
          heading: "Holds",
          items: [
            "Notes are files in git",
            "The UI binds 127.0.0.1 only",
            "Hooks never deny or rewrite a tool call",
            "`init` writes only inside the repository",
            "`eject` removes exactly what `init` added",
            "The relay never receives code",
            "Tests reach no model and no network",
          ],
        },
        {
          heading: "A judgement",
          items: [
            "Edges are syntactic, with a confidence each",
            "Commit-to-symbol links use today's line numbers",
            "A session's commits are matched by time and files",
            "`ask` is lexical",
          ],
        },
        {
          heading: "Not yet",
          items: [
            "A hook for opencode 2",
            "Edits made through shell commands",
            "Accounts on the relay",
            "Type-accurate resolution",
          ],
        },
      ],
      link: { text: "Read the limitations", href: "reference#limitations" },
    },

    {
      kind: "questions",
      id: "questions",
      title: "Before you wire anything",
      questions: [
        {
          title: "Does anything leave my machine?",
          body: "Only when you ask: `ask --explain` and `distill` send what sgx found to the `claude` CLI, `sgx github sync` reads GitHub, and a relay you joined receives session summaries without code.",
        },
        {
          title: "What does it write into my repository?",
          body: "`.sgx/` with the index (ignored), `.sgx/notes/` and `.sgx/reviews/` (committed), and with `init` the entries in `.claude/settings.json`, `.mcp.json`, `.codex/config.toml` or `opencode.json` and `AGENTS.md`. `eject` removes those entries.",
        },
        {
          title: "Why not put everything in CLAUDE.md?",
          body: "That works, and every note then rides on every turn. With twenty notes it cost about 1.9 times as much per run in our benchmark, and the gap grows with the notes. A hook pays only for the notes of the files opened.",
        },
        {
          title: "Which agents does it work with?",
          body: "Claude Code (hooks and MCP), Codex (hooks and MCP, once the project is trusted) and opencode (MCP and a notes index in AGENTS.md). Sessions are read from Claude Code and Codex.",
        },
        {
          title: "What happens when I rename something?",
          body: "The note's anchor stops resolving and the note says its code is gone. `sgx reanchor` moves it to the one symbol with the same body or name, and reports anything ambiguous instead of guessing.",
        },
      ],
    },

    {
      kind: "start",
      id: "start",
      title: "Install and start",
      lede: "Run `bunx sgx.sh init --claude` in a repository; there is nothing to install first. It needs Bun 1.4+ and git.",
      panels: [snippet("bunx sgx.sh init --claude", "Install and start"), terminal("sgx brief src/auth/login.ts")],
      notes: [
        {
          title: "Pick your agent",
          body: "`sgx init` takes `--claude`, `--codex` or `--opencode`, alone or together. Existing hooks, servers and instructions are kept.",
        },
        {
          title: "Take it back out",
          body: "`sgx eject` removes the hooks, MCP entries and the AGENTS.md block, and nothing else. Notes stay; they are yours.",
        },
      ],
    },
  ],

  footer: {
    credit:
      "Built by linesofcode, who also writes [Jev](https://typesafe.sh) and a shelf of open source libraries. sgx is what they wanted while working beside coding agents all day: what the team learned, in front of the agent when it opens the file.",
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
    lede: "The landing page argues a case. This is the README itself: every command and every captured run, in the order the repository keeps them.",
  },
};
