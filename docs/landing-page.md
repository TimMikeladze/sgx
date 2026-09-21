# Landing page

`bun run site` writes `site/index.html`. This document records what the page is and
the one rule that keeps it honest.

## What changed

The page used to open on the architecture. It now opens on the argument, in the order a reader
asks the questions: how do I use it (`usage`, three commands), why does it need a graph and not
grep (`why-graph`: `find`, `impact`, `docs`), what does it do for me (`for-you`: the diff, the
pull request, CI, nothing to host) and what does it do for my agent (`for-agents`: the repo map,
the budget, the ledger, the post-edit hook). The cost-of-finding, budget and edit-time sections
follow as the detail behind those four.

Installation is production installation: `bunx sgx.sh init --global`. Nothing on the page
mentions a checkout, `bun link` or a build; that material lives in `docs/development.md`.

## The rule

**Authored copy may be written in the generator. Examples may not.**

Every terminal block, every command and every number on the page is pulled out of
`README.md` by the command that produced it:

```ts
terminal("sgx context login --budget 200")
```

`renderPage` resolves that against the README's fenced blocks and throws if it is
not there — or if two blocks match, which is how a second `$ sgx check` example in
the README turned into a build failure rather than a page showing the wrong one.
`snippet("some unique line", "label")` disambiguates. So a command shown on the landing page is a command that was really
run, and deleting or editing a README example breaks the build rather than leaving
the page stale. Headlines, eyebrows and section prose are landing-page copy and
live in `scripts/site-content.ts`.

The whole README still reaches the site: `site/reference.html` renders every `##`
section, in order, behind a sticky contents column. The landing page links to it
from the header, the boundaries section and the footer.

## Design

Dark first and near-black: `oklch(12.5% 0 0)` paper, a `15.5%` band for alternating
sections and code-panel bars, `18.5%` for anything raised — panels, chips, controls.
Depth comes from that lightness ladder alone; there are no shadows and no gradients.
The chrome is greyscale, and colour is reserved for meaning: green for pass, red for fail,
amber for warn, and one blue accent for handles, focus rings and link underlines on hover.
OKLCH throughout. System sans and system mono — no network fonts. Headlines are sentence
case with no full stop, an H2 is six words or fewer, and there is no eyebrow above it: the
heading is the label.

**Light, dark and system all ship.** Both token sets are in the stylesheet
(`:root` and `:root[data-theme="light"]`), plus a `prefers-color-scheme: light` block that
applies the light tokens when `data-theme` is unset, so with scripts off the page still
follows the OS and defaults to dark. A three-state toggle in the header (system → dark →
light, sun/moon/monitor glyph) persists under the `sgx-theme` key in `localStorage`. The
test computes contrast for `--body`, `--soft` and `--ink` against paper, band and raise in
both schemes and requires 4.5:1.

The hero is the product mark, the H1, a lede with two real links (tree-sitter and the
maker), one action row and a version line — no panel beside it. The action row is three
controls: the install command as a copy `<button>` on a raised chip, a `For agents`
disclosure (`llms.txt`, `AGENTS.md`, copy page as Markdown), and `Documentation` as the one
solid control. The header carries the brand, the section links — off-site ones marked `↗` —
the icon links (GitHub, X, LinkedIn, in that order, never collapsing) and the theme toggle.
There is no byline and no call-to-action button in the header.

Components, in the order the page uses them:

| Component | Used for |
| --- | --- |
| Steps | `usage`: index, ask, guard — three cards, each with its command |
| Cards | `why-graph` and the cost of finding: three real outputs, each with a title and prose |
| Split | Prose notes on the left, one or two terminal panels on the right |
| Annotated | A terminal panel beside numbered notes that read it line by line |
| Tiles | The language grid, a lettered tile and a `DEEP`/`OUTLINE` badge per entry |
| Columns | Three counted lists: what holds, what is a judgement, what is not in v0.1 |
| Measured | Six figures read out of the benchmark block by regex, above the block itself |
| Questions | An accordion of short answers, each stating where it is enforced |
| Start | `bunx sgx.sh init --global`, and what `sgx stats` reports afterwards |

One authored list in `PAGE.social` drives both ends of the page: label, href, icon name (or
`"text"`) and `where` it appears. The header carries GitHub, X and LinkedIn; the footer
carries those plus Discord, and the site's own domain as a text link, because a domain is
not a brand mark. The GitHub entry uses `href: "repo"`. Each icon link's accessible name is
its label in a visually hidden span.

Icons come in two sets and are never mixed: `GLYPHS`, one stroked set on a 24 grid at 1.7
weight (controls only), and `BRAND`, the real marks (simple-icons, CC0) filled with
`currentColor`. Which icon a thing uses is content, named by `IconName`.

## Metadata and the agent surface

`bun run site` writes six files, all from the same model, so the title and the
origin are written once:

| File | What it carries |
| --- | --- |
| `index.html` | The landing page |
| `reference.html` | The README, unabridged, behind a sticky contents column |
| `llms.txt` | The project in Markdown: the lede, one `##` per capability with its prose and its captured example, then the links |
| `AGENTS.md` | Install, the smallest real run, the MCP tool table lifted from the README, and the three mistakes that waste a context window |
| `index.md`, `reference.md` | Each page as Markdown, so "copy page as Markdown" has something to point at |
| `sitemap.xml` | Every page the build wrote, under `PAGE.origin` |
| `robots.txt` | Allow everything, and name the sitemap |

Each page's head carries a canonical URL, `og:title`/`description`/`type`/`url`,
a Twitter card and a `SoftwareSourceCode` JSON-LD block whose `name`,
`softwareVersion`, `url` and `codeRepository` come from the model rather than
being retyped. Each page carries three inline scripts and nothing else: the JSON-LD (runs nothing), the
theme boot script in the `<head>` before the stylesheet, and a small handler for the toggle
and the copy buttons. The page works with both scripts removed. The test asserts the count and
that each script stays under 30 lines. `og.png` is real: a committed 1200×630 card carrying
the product mark, the H1, a lede line and the install command, drawn with the page's tokens
from `scripts/og-card.html` (the header comment there has the Chrome command). The test reads
its IHDR and fails if the dimensions stop matching the tags. There is no `license` in the
JSON-LD because the package declares none.

## Files

- `scripts/site-content.ts` — the page model: copy, and which README example each block takes.
- `scripts/build-site.ts` — README parsing, block resolution, both renderers, CSS.
- `scripts/site.test.ts` — asserts every reference resolves, every H2 is six words or fewer and every lede names a real option in inline code, both token sets and 4.5:1 contrast in both schemes, the toggle and its storage key, the header and footer icon links in order, the head metadata and JSON-LD, every README section reaches the reference page, both files are self-contained, and every committed file is current.
- `scripts/og-card.html` — the source of `site/og.png`.
