# Landing page

`bun run site` writes `site/`: `index.html`, `reference.html` (the README, rendered), `llms.txt`,
`AGENTS.md`, `index.md`, `reference.md`, `sitemap.xml` and `robots.txt`. The page model is
`scripts/site-content.ts`; `scripts/build-site.ts` renders it. `bun run site-screens` recaptures
the web UI screenshots in `site/screens/`.

## What the page says

sgx is project memory for coding agents. The page leads with what a reader gets, then shows it,
then explains the mechanics. Each section opens with one plain sentence on the value; hook names
(`UserPromptSubmit`, `PreToolUse`) belong in captions, not headings or ledes.

| Section | Kind | What it shows |
| --- | --- | --- |
| `how` | flow | The loop: people and agents write notes, sgx indexes, hooks hand context to the agent, a person reviews |
| `results` | figures | Benchmark figures with and without sgx, and where sgx cost more |
| `memory` | split | The five note kinds, `sgx note`, the note file and what the agent sees |
| `decisions` | shot | Agents propose, a person accepts; the Memory screenshot |
| `prompt` | split | What a prompt gets from the index, with the rename example |
| `search` | flow | How `find` ranks, with `sgx find` and the search hook |
| `graph` | graph | The neighbourhood of `login` drawn from `sgx graph`, the Explore screenshot |
| `index` | tiles | Languages from `LANGUAGE_META`, `sgx symbols` |
| `ask` | cards | `ask`, `brief`, `notes`; the Ask screenshot |
| `review` | annotated | `sgx review`; the Review screenshot |
| `sessions` | split | Handoff, digest, relay; the Agents screenshot |
| `ui` | shot | The project page of `sgx ui` |
| `questions`, `start` | | What leaves the machine, what is written, install |

## The rule

**Authored copy may be written in the generator. Examples may not.**

Every terminal block on the page is pulled out of `README.md`:

```ts
terminal("sgx review")                                  // the block with `$ sgx review` in it
snippet("formatPerson: appears nowhere yet", "label")   // the one block containing that line
```

`resolve` throws when no block or more than one matches, so editing or deleting a README example
breaks the build instead of leaving the page stale. The same holds for the rest of what the page
shows as fact:

- Benchmark figures (`kind: "figures"`) must appear verbatim in the README or `docs/v2/agents.md`,
  both numbers of a figure in the same paragraph or table row. Rerun the benchmark, update those
  docs, then the figures. `higher: true` marks a figure where the bigger number wins; the card says
  which way is better.
- The graph diagram's labels must appear in the `sgx graph` block it names, each item under its
  own label, and `center.kind` must match what the block prints.
- Every flow arrow but the last carries a label saying what passes along it.
- Languages are read from `LANGUAGE_META`, not typed.
- A screenshot named in the model must exist in `site/screens/`, or the build throws.

## Screenshots

`scripts/site-screens.ts` builds the JSON contract fixture (`test/helpers/json-contract.ts`: the
mini repository with history, a Claude Code session in a stand-in home directory, an uncommitted
change), adds a rule, a gotcha and three concept notes, starts `sgx ui` and screenshots six routes at
1440×900 through Chrome's DevTools protocol, once with the system theme emulated dark and once light,
as `<name>-dark.jpg` and `<name>-light.jpg`. The page carries both and CSS shows the one matching
its theme, including a theme picked with the toggle; the hidden copy is lazy and never downloads. Each shot waits until the page's loading text is gone.
`CHROME` overrides the browser path. The model directory is the real one, so nothing downloads.
A route still loading after 20 s fails the run instead of writing a half-loaded shot, and each step
(Chrome starting, the UI listening, a DevTools call) gives up after 30 s. `SCREENS` must list
exactly the screenshots the page model names; the site test checks.

## Constraints the tests hold

- An H2 is six words or fewer, sentence case, no full stop; the H1 is eight or fewer.
- A section lede is at most three sentences.
- The hero lede's first sentence is the meta description: at most 160 characters, ending in a full stop.
- Install is `bunx sgx.sh …`. No checkout, `bun link` or build step on the page.
- The header has no byline. GitHub, X and LinkedIn are header icons; Discord is footer only.
- Three inline scripts per page, each under 30 lines; images load from `screens/` beside the page.
- The committed `site/` files equal a fresh render, so run `bun run site` after editing the README.

## Design

Dark first, near-black OKLCH greys (`12.5%` paper, `15.5%` band, `18.5%` raised), no shadows or
gradients. System fonts. Light, dark and system themes ship.

Diagrams use six hues (`--c-blue`, `--c-violet`, `--c-teal`, `--c-amber`, `--c-pink`, `--c-green`),
each with a light-theme value. The renderer hands one to every flow box, graph group and figure
through `--tone`, in that order, and a box's arrow and label take its hue. Note kinds keep a fixed
hue (`tone` on the note): decision blue, rule green, gotcha amber, concept violet, question pink.
The blue accent marks the graph's centre and the return arrow of the loop.

Diagrams are HTML and CSS, not SVG, so their text stays readable on a phone. Flows run left to
right and stack top to bottom under 820px, where the return arrow hides and the loop line stays.
The graph joins each group to a bus on its side and the bus to the centre; under 1000px the
symbol comes first and the groups stack under it without lines. Figures draw a bar for each side,
scaled to the larger number. The dot moving along each arrow stops under `prefers-reduced-motion`.

## The card image

`site/og.png` is a 1200×630 screenshot of `scripts/og-card.html`. Keep its words in step with
`hero.headline` and `hero.install`, and regenerate with the Chrome command in its header comment.
