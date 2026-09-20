# Landing page

`bun run site` writes `site/index.html`. This document records what the page is and
the one rule that keeps it honest.

## What changed

The first version rendered `README.md` top to bottom: every `##` became a section,
reference sections folded. That is a documentation page, not a landing page. It had
no argument, no shape, and the reader met the CLI reference before they knew what
sgx was for.

The redesign keeps the source-of-truth rule and adds a composition.

The page now opens on the argument rather than the architecture. The hero says what
an agent stops paying for, and the first section after it — *the cost of finding* —
puts `find`, `outline` and `show --level` side by side as the replacement for
grepping and reading whole files. The benchmark section carries the savings figures
next to the latencies, including the one comparison that is not a saving.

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
Depth comes from that lightness ladder alone; there are no shadows and no gradients,
because on a near-black background a shadow reads as dirt. The chrome is greyscale,
and colour is reserved for meaning: green for pass, red for fail, amber for warn, and
one blue accent for handles, focus rings and link underlines on hover. OKLCH
throughout, so the neutral steps stay even. System sans and system mono — no network
fonts. Headlines are sentence case and end in a full stop.

The hero is the product mark, the H1, the lede, one action row and a version line.
The action row is three controls: the install command as a `<code>` on a raised chip
(the page ships no script, so the reader selects it rather than clicking copy), a
`For agents` disclosure listing the files the build writes, and `Documentation` as the
one solid control. The header carries the brand, `by linesofcode`, the section links —
an off-site one marked `↗` — and the icon links, which never collapse. There is no
call-to-action button in the header; duplicating the hero's is what makes a page look
like a template.

Components, in the order the page uses them:

| Component | Used for |
| --- | --- |
| Hero | Headline, lede, two buttons, and a code panel of real output on the right |
| Cards (the cost of finding) | `find`, `outline`, `show --level`: the three commands that replace reading files to locate code |
| Steps | Index once, ask, guard the edit — three cards, each with its command |
| Split | Prose on the left, one terminal panel on the right |
| Cards (edit-time checks) | Three terminal panels in a row, each captioned with eyebrow, title, prose |
| Split (documents) | What a document governs, beside `sgx docs --stale` and the finding it feeds |
| Annotated | A terminal panel beside numbered notes that read it line by line |
| Tiles | The language grid, a lettered tile and a `DEEP`/`OUTLINE` badge per entry |
| Columns | Three counted lists: what holds, what is a judgement, what is not in v0.1 |
| Measured | Six figures read out of the benchmark block by regex, above the block itself |
| Table | The MCP tool surface and the benchmark, as tables |
| Questions | An accordion of short answers, each stating where it is enforced |
| Start | Install and the full gate, as two shell panels |

The reference page reuses the same header, footer and stylesheet, so moving
between the two changes only what is between them.

One authored list in `PAGE.social` drives both ends of the page: each entry is a
label, an href, an icon name — or `"text"` — and `where` it appears. The header
always carries X and GitHub as icons and never hides them at small widths; the
footer carries those plus LinkedIn, and the site's own domain as a text link,
because a domain is not a brand mark. The GitHub entry uses `href: "repo"`, so it
follows the repository the site was built from. Each icon link's accessible name is
its label in a visually hidden span, and the SVG is `aria-hidden`.

Icons come in two sets and are never mixed. `GLYPHS` is one stroked set on a 24
grid at 1.7 weight: every section eyebrow and card eyebrow opens with one, as do
the buttons. `BRAND` holds the real marks (simple-icons, CC0), solid and filled
with `currentColor` so they inherit the row's colour rather than rendering black.
Which icon a thing uses is content, named by `IconName`, so an unknown name fails
the build; the SVG itself is markup and lives in the renderer.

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
being retyped. The JSON-LD is the only `<script>` on either page, and it executes
nothing — the self-containment test asserts there is exactly one. `og.png` is real: a committed 1200×630 card carrying the product mark, the H1, the
lede and the install command, drawn with the same tokens as the page. The test reads
its IHDR and fails if the dimensions stop matching the tags.

## Files

- `scripts/site-content.ts` — the page model: copy, and which README example each block takes.
- `scripts/build-site.ts` — README parsing, block resolution, both renderers, CSS.
- `scripts/site.test.ts` — asserts every reference resolves, every section lede names a real option in inline code, the head metadata and JSON-LD are present,, every README section reaches the reference page, both files are self-contained, and both committed pages are current.
