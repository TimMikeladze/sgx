/**
 * Build `site/index.html` — the landing page.
 *
 *   bun run site
 *
 * The composition lives in `scripts/site-content.ts`: headlines, section prose and the order they
 * appear in. The examples do not. Every terminal block on the page is resolved out of `README.md`
 * by a command that appears inside it, and an unresolved reference throws, so a command shown here
 * is a command that was really run and a deleted README example breaks the build. Sections the
 * composition does not use still reach the page, folded, under Reference — nothing is dropped.
 *
 * Output is self-contained: inline CSS, system fonts, and two small inline scripts (the theme boot
 * and the toggle/copy handlers) that the page works without. See `docs/landing-page.md`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { marked } from "marked";
import pkg from "../package.json" with { type: "json" };
import { project } from "./process.ts";
import { PAGE, type IconName, type Note, type Page, type Ref, type Section, type Shot, type Social, type Stage, type Stat, type Figure, type Icon, type Tone } from "./site-content.ts";

export interface DocSection {
  /** The `##` heading text. */
  title: string;
  /** A slug for the anchor and the nav. */
  id: string;
  /** Markdown body, heading excluded. */
  body: string;
}

export interface Doc {
  title: string;
  /** Paragraphs before the first `##`: the hero copy. */
  intro: string;
  sections: DocSection[];
}

/** One fenced block of the README, with the shell commands it shows. */
export interface Block {
  lang: string;
  text: string;
  commands: string[];
}

export const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "section";

/** Split a markdown document on its `##` headings, keeping fenced blocks intact. */
export function parseDoc(markdown: string): Doc {
  const lines = markdown.split("\n");
  let title = "";
  const intro: string[] = [];
  const sections: DocSection[] = [];
  let current: DocSection | null = null;
  let fenced = false;
  for (const line of lines) {
    if (line.startsWith("```")) fenced = !fenced;
    if (!fenced && line.startsWith("# ") && !title) {
      title = line.slice(2).trim();
      continue;
    }
    if (!fenced && line.startsWith("## ")) {
      const heading = line.slice(3).trim();
      current = { title: heading, id: slug(heading), body: "" };
      sections.push(current);
      continue;
    }
    if (current) current.body += `${line}\n`;
    else if (title) intro.push(line);
  }
  return { title, intro: intro.join("\n").trim(), sections: sections.map((s) => ({ ...s, body: s.body.trim() })) };
}

/** Every fenced block in the document, in order. */
export function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  let open: Block | null = null;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) {
      if (open) {
        open.text = open.text.replace(/\n$/, "");
        blocks.push(open);
        open = null;
      } else {
        open = { lang: line.slice(3).trim() || "text", text: "", commands: [] };
      }
      continue;
    }
    if (!open) continue;
    open.text += `${line}\n`;
    if (line.startsWith("$ ")) open.commands.push(line.slice(2).trim());
  }
  return blocks;
}

/**
 * Find the README block a page reference points at. Throwing here is the whole guarantee: the page
 * cannot show an example the README does not, and cannot keep showing one the README dropped.
 */
export function resolve(ref: Ref, blocks: Block[]): Block {
  const matches = ref.command
    ? blocks.filter((b) => b.commands.includes(ref.command as string))
    : blocks.filter((b) => b.text.includes(ref.contains as string));
  const what = ref.command ? `command \`$ ${ref.command}\`` : `text \`${ref.contains}\``;
  if (matches.length === 0) throw new Error(`site: no README block shows ${what}`);
  if (matches.length > 1) throw new Error(`site: ${matches.length} README blocks show ${what}; make the reference unique`);
  return matches[0] as Block;
}

/** Read one figure out of a block, so a number printed on the page is a number from a real run. */
export function figure(block: Block, stat: Stat): string {
  const match = block.text.match(stat.from);
  if (!match?.[1]) throw new Error(`site: "${stat.label}" did not match in the referenced block`);
  return match[1];
}

const escape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The few tokens that carry meaning in sgx's own output: the prompt, pass/fail, the severity a
 * `check` line opens with, and a symbol handle. Applied to already-escaped text in one pass, so
 * nothing is highlighted inside markup this function itself inserted.
 */
function colorize(escaped: string): string {
  return escaped.replace(
    /(^\$ )|(\bPASS\b)|(\bFAIL\b)|(^(?:warn|error|info)\b)|(@[a-z0-9]{5}\b)/gm,
    (match, prompt, pass, fail, severity, handle) => {
      if (prompt) return `<span class="t-prompt">$ </span>`;
      if (pass) return `<span class="t-pass">${match}</span>`;
      if (fail) return `<span class="t-fail">${match}</span>`;
      if (severity) return `<span class="t-${match === "error" ? "fail" : match === "warn" ? "warn" : "note"}">${match}</span>`;
      if (handle) return `<span class="t-handle">${match}</span>`;
      return match;
    },
  );
}

/** A code card: a bar naming what produced the output, and the output. */
function panel(block: Block, extra = "", name?: string): string {
  const command = block.commands[0];
  const body = command ? block.text.split("\n").slice(1).join("\n").replace(/^\n+/, "") : block.text;
  const label = command ? `<span class="p-dollar" aria-hidden="true">$</span><code>${escape(command)}</code>` : `<code>${escape(name ?? block.lang)}</code>`;
  // An unnamed block's bar already says its language; do not print it twice.
  const tag = command ? (block.commands.length > 1 ? `${block.commands.length} commands` : "captured output") : name ? block.lang : "";
  return [
    `<figure class="panel">`,
    `<figcaption class="p-bar">${label}${tag ? `<span class="p-tag">${escape(tag)}</span>` : ""}</figcaption>`,
    `<pre class="p-body"><code>${colorize(escape(body))}</code></pre>`,
    extra,
    `</figure>`,
  ].join("");
}

const notes = (items: Note[], cls = "notes"): string =>
  `<div class="${cls}">${items
    .map((n) => (n.tone ? `<div class="note toned" style="${tone(n.tone)}"><h3><span class="kind">${inline(n.title)}</span></h3><p>${inline(n.body)}</p></div>` : `<div class="note"><h3>${inline(n.title)}</h3><p>${inline(n.body)}</p></div>`))
    .join("")}</div>`;

const TONES: Tone[] = ["blue", "violet", "teal", "amber", "pink", "green"];
const tone = (t: Tone): string => `--tone: var(--c-${t})`;

/** 24px stroke icons, drawn for this page. */
const ICONS: Record<Icon, string> = {
  people: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><circle cx="17" cy="9" r="2.5"/><path d="M15.5 14.2c3 .2 5.5 2.6 5.5 5.8"/>',
  store: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  agent: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3"/><path d="M13 15h4"/>',
  review: '<path d="M20 6 9 17l-5-5"/>',
  question: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  merge: '<path d="M4 6h16"/><path d="M4 12h12"/><path d="M4 18h8"/>',
};
const diagramIcon = (name: Icon): string =>
  `<span class="d-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg></span>`;

/** Section copy is markdown so it can carry `code` and emphasis; it is never block markdown. */
const inline = (text: string): string => marked.parseInline(text) as string;

const head = (id: string, title: string, lede?: string): string =>
  `<h2 id="${id}-title">${inline(title)}</h2>${lede ? `<p class="lede">${inline(lede)}</p>` : ""}`;

/** A screenshot from `site/screens/`; a missing file fails the build like a missing example. */
function screen(shot: Shot): string {
  if (!existsSync(join(project, "site", "screens", `${shot.src}.jpg`))) throw new Error(`site: site/screens/${shot.src}.jpg is missing; run bun scripts/site-screens.ts`);
  return `<figure class="shot"><img src="screens/${escape(shot.src)}.jpg" width="1440" height="900" alt="${escape(shot.alt)}" loading="lazy" decoding="async"><figcaption class="caption">${inline(shot.caption)}</figcaption></figure>`;
}

/** Boxes joined by labelled arrows: left to right on a wide screen, top to bottom on a narrow one. */
function flow(stages: Stage[], loop?: string): string {
  const boxes = stages
    .map((s, i) => {
      const t = TONES[i % TONES.length]!;
      const items = s.lanes
        ? `<ul class="lanes">${s.items.map((item, j) => `<li style="${tone(TONES[(j + 2) % TONES.length]!)}">${inline(item)}</li>`).join("")}</ul>`
        : `<ul>${s.items.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`;
      const box = `<div class="flow-stage" role="listitem" style="${tone(t)}"><h3>${s.icon ? diagramIcon(s.icon) : ""}${inline(s.title)}</h3>${items}</div>`;
      const edge = s.edge
        ? `<div class="flow-edge" role="listitem" style="${tone(t)}"><span class="flow-arrow" aria-hidden="true"></span><span class="flow-label">${inline(s.edge)}</span></div>`
        : "";
      return box + edge;
    })
    .join("");
  // The return arrow runs under the boxes from the last back to the first; it hides when they stack.
  const back = loop
    ? `<div class="flow-return" style="--n: ${stages.length}" aria-hidden="true"></div><p class="flow-loop"><span aria-hidden="true">↺</span> ${inline(loop)}</p>`
    : "";
  return `<div class="flow" role="list">${boxes}</div>${back}`;
}

/** A figure with two bars, with and without sgx, scaled to the larger of the two. */
function figureCard(f: Figure, t: Tone): string {
  const n = (s: string) => Number.parseFloat(s.replace(/,/g, "")) || 0;
  const max = Math.max(n(f.value), n(f.against)) || 1;
  const bar = (cls: string, label: string, v: string) =>
    `<div class="bar ${cls}"><span class="bar-k">${label}</span><span class="bar-t"><span style="width: ${Math.max(1.5, (n(v) / max) * 100).toFixed(1)}%"></span></span><span class="bar-v">${escape(v)}</span></div>`;
  return `<div class="fig" style="${tone(t)}"><p class="fig-v">${escape(f.value)}</p><p class="fig-l">${inline(f.label)}</p><div class="bars">${bar("bar-with", "with sgx", f.value)}${bar("bar-without", "without", f.against)}</div></div>`;
}

/** One symbol in the middle, the groups the graph links to it on either side, each edge named. */
function graphDiagram(center: { name: string; detail: string }, groups: { label: string; items: string[] }[]): string {
  const half = Math.ceil(groups.length / 2);
  const group = (side: string, offset: number) => (g: { label: string; items: string[] }, i: number) =>
    `<div class="g-group g-${side}" style="${tone(TONES[(i + offset) % TONES.length]!)}"><p class="g-edge">${escape(g.label)}</p><ul>${g.items.map((i) => `<li><code>${escape(i)}</code></li>`).join("")}</ul></div>`;
  return [
    `<div class="graph" role="group" aria-label="${escape(`What sgx links to ${center.name}`)}">`,
    `<div class="g-side left" style="--k: ${half}">${groups.slice(0, half).map(group("left", 0)).join("")}</div>`,
    `<div class="g-center"><span class="g-kind">function</span><code class="g-name">${escape(center.name)}</code><span class="g-detail">${escape(center.detail)}</span></div>`,
    `<div class="g-side right" style="--k: ${groups.length - half}">${groups.slice(half).map(group("right", half)).join("")}</div>`,
    "</div>",
  ].join("");
}

function renderSection(section: Section, blocks: Block[], index: number, opts: Options): string {
  const band = index % 2 === 1 ? " band" : "";
  const open = `<section class="section${band}" id="${section.id}" aria-labelledby="${section.id}-title"><div class="shell">`;
  const close = `</div></section>`;
  const panels = (refs: Ref[], caption?: string) =>
    `<div class="stack">${refs.map((r) => panel(resolve(r, blocks), "", r.label)).join("")}${caption ? `<p class="caption">${inline(caption)}</p>` : ""}</div>`;
  const shotRow = (shot?: Shot) => (shot ? `<div class="shot-row">${screen(shot)}</div>` : "");

  switch (section.kind) {
    case "steps":
      return `${open}${head(section.id, section.title, section.lede)}
<ol class="steps">${section.steps
        .map((step) => {
          resolve({ command: step.command }, blocks);
          return `<li><h3>${inline(step.title)}</h3><p>${inline(step.body)}</p><p class="step-cmd"><span aria-hidden="true">$</span> <code>${escape(step.command)}</code></p></li>`;
        })
        .join("")}</ol>${close}`;

    case "split":
      return `${open}${head(section.id, section.title, section.lede)}
<div class="split">${notes(section.notes)}${panels(section.panels, section.caption)}</div>${shotRow(section.shot)}${close}`;

    case "cards":
      return `${open}${head(section.id, section.title, section.lede)}
<div class="cards">${section.cards
        .map((c) => `<div class="card">${panel(resolve(c.block, blocks))}<h3>${inline(c.title)}</h3><p>${inline(c.body)}</p></div>`)
        .join("")}</div>${shotRow(section.shot)}${close}`;

    case "annotated":
      return `${open}${head(section.id, section.title, section.lede)}
<div class="split wide-left">${panel(resolve(section.block, blocks))}<ol class="annots">${section.notes
        .map((n) => `<li><span class="annot-n">${section.notes.indexOf(n) + 1}</span><div><strong>${inline(n.title)}</strong> ${inline(n.body)}</div></li>`)
        .join("")}</ol></div>${shotRow(section.shot)}${close}`;

    case "tiles":
      return `${open}${head(section.id, section.title, section.lede)}
<div class="tiles">${section.tiles
        .map(
          (t, i) =>
            `<div class="tile"><span class="tile-mark" data-hue="${i % 8}" aria-hidden="true">${escape(t.short)}</span><span class="tile-name">${escape(t.name)}</span>${t.badge ? `<span class="badge ${t.badge.toLowerCase()}">${escape(t.badge)}</span>` : ""}</div>`,
        )
        .join("")}</div><p class="footnote">${inline(section.footnote)}</p>${section.notes || section.panels ? `<div class="split">${notes(section.notes ?? [])}${panels(section.panels ?? [])}</div>` : ""}${close}`;

    case "measured": {
      const block = resolve(section.block, blocks);
      return `${open}${head(section.id, section.title, section.lede)}
<div class="stats">${section.stats.map((s) => `<div class="stat"><span class="stat-v">${escape(figure(block, s))}</span><span class="stat-l">${escape(s.label)}</span></div>`).join("")}</div>
${panel(block, "", section.block.label)}<p class="footnote">${inline(section.footnote)}</p>${close}`;
    }

    case "columns":
      return `${open}${head(section.id, section.title, section.lede)}
<div class="columns">${section.columns
        .map(
          (c) =>
            `<div class="column"><p class="col-head"><span>${escape(c.heading)}</span><span class="col-n">${c.items.length}</span></p><ul>${c.items.map((i) => `<li>${inline(i)}</li>`).join("")}</ul></div>`,
        )
        .join("")}</div><p class="more"><a href="${escape(link(section.link.href, opts))}">${inline(section.link.text)}</a></p>${close}`;

    case "questions":
      return `${open}${head(section.id, section.title)}
<div class="qa">${section.questions
        .map((q) => `<details class="q"><summary><span>${inline(q.title)}</span><span class="q-mark" aria-hidden="true"></span></summary><p>${inline(q.body)}</p></details>`)
        .join("")}</div>${close}`;

    case "start":
      return `${open}${head(section.id, section.title, section.lede)}
<div class="split">${notes(section.notes)}${panels(section.panels)}</div>${close}`;

    case "flow":
      return `${open}${head(section.id, section.title, section.lede)}
${flow(section.stages, section.loop)}<p class="caption">${inline(section.caption)}</p>${section.notes || section.panels ? `<div class="split">${notes(section.notes ?? [])}${panels(section.panels ?? [])}</div>` : ""}${close}`;

    case "figures":
      return `${open}${head(section.id, section.title, section.lede)}
<div class="figures">${section.figures.map((f, i) => figureCard(f, TONES[i % TONES.length]!)).join("")}</div><p class="footnote">${inline(section.footnote)}</p>${close}`;

    case "graph":
      return `${open}${head(section.id, section.title, section.lede)}
${graphDiagram(section.center, section.groups)}<p class="caption">${inline(section.caption)}</p>${shotRow(section.shot)}<div class="shot-row">${panel(resolve(section.block, blocks))}</div>${close}`;

    case "shot":
      return `${open}${head(section.id, section.title, section.lede)}
<div class="split shot-split">${notes(section.notes)}${screen(section.shot)}</div>${close}`;
  }
}

/** Reference-area markdown: the README rendered as written. */
function markdownToHtml(md: string, blocks: Block[]): string {
  const renderer = new marked.Renderer();
  renderer.code = ({ text }) => {
    const found = blocks.find((b) => b.text === text);
    return panel(found ?? { lang: "text", text, commands: text.startsWith("$ ") ? [text.split("\n")[0]!.slice(2)] : [] });
  };
  renderer.table = (token) => {
    const header = token.header.map((c) => `<th>${inline(c.text)}</th>`).join("");
    const rows = token.rows.map((row) => `<tr>${row.map((c) => `<td>${inline(c.text)}</td>`).join("")}</tr>`).join("");
    return `<div class="table-wrap"><table><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>`;
  };
  renderer.heading = ({ text, depth }) => `<h${depth + 1} class="sub" id="${slug(text)}">${inline(text)}</h${depth + 1}>`;
  return marked.parse(md, { renderer, async: false }) as string;
}

const CSS = `
:root {
  color-scheme: dark;
  --paper: oklch(12.5% 0 0);
  --band: oklch(15.5% 0 0);
  --raise: oklch(18.5% 0 0);
  --ink: oklch(98.5% 0 0);
  --body: oklch(78% 0 0);
  --soft: oklch(64% 0 0);
  --line: oklch(100% 0 0 / .11);
  --line-soft: oklch(100% 0 0 / .06);
  --accent: oklch(72% 0.15 250);
  --green: oklch(75% 0.17 150);
  --red: oklch(70% 0.19 20);
  --amber: oklch(80% 0.15 85);
  --c-blue: oklch(72% 0.15 250); --c-violet: oklch(72% 0.16 300); --c-teal: oklch(77% 0.12 190);
  --c-amber: oklch(81% 0.14 80); --c-pink: oklch(73% 0.17 355); --c-green: oklch(77% 0.16 150);
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
:root[data-theme="light"] {
  color-scheme: light;
  --paper: oklch(99% 0 0); --band: oklch(97% 0 0); --raise: oklch(100% 0 0);
  --ink: oklch(14.5% 0 0); --body: oklch(38% 0 0); --soft: oklch(48% 0 0);
  --line: oklch(0% 0 0 / .12); --line-soft: oklch(0% 0 0 / .06);
  --accent: oklch(52% 0.18 250);
  --green: oklch(50% 0.16 150); --red: oklch(50% 0.19 25); --amber: oklch(55% 0.13 80);
  --c-blue: oklch(54% 0.18 255); --c-violet: oklch(52% 0.2 300); --c-teal: oklch(55% 0.11 195);
  --c-amber: oklch(60% 0.14 70); --c-pink: oklch(55% 0.2 355); --c-green: oklch(53% 0.15 150);
}
/* With the script removed the page still honours the OS theme, and stays dark when the OS says nothing. */
@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]):not([data-theme="light"]) {
    color-scheme: light;
    --paper: oklch(99% 0 0); --band: oklch(97% 0 0); --raise: oklch(100% 0 0);
    --ink: oklch(14.5% 0 0); --body: oklch(38% 0 0); --soft: oklch(48% 0 0);
    --line: oklch(0% 0 0 / .12); --line-soft: oklch(0% 0 0 / .06);
    --accent: oklch(52% 0.18 250);
    --green: oklch(50% 0.16 150); --red: oklch(50% 0.19 25); --amber: oklch(55% 0.13 80);
    --c-blue: oklch(54% 0.18 255); --c-violet: oklch(52% 0.2 300); --c-teal: oklch(55% 0.11 195);
    --c-amber: oklch(60% 0.14 70); --c-pink: oklch(55% 0.2 355); --c-green: oklch(53% 0.15 150);
  }
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 1rem/1.6 var(--sans); -webkit-font-smoothing: antialiased; }
a { color: var(--ink); text-decoration: underline; text-decoration-color: var(--line); text-underline-offset: .18em; text-decoration-thickness: 1px; }
a:hover { text-decoration-color: var(--accent); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 3px; }
code, pre, kbd { font-family: var(--mono); font-variant-ligatures: none; }
/* A long inline command must break rather than widen the page; a pre ignores this and scrolls. */
code { overflow-wrap: break-word; }
h1, h2, h3 { letter-spacing: -.02em; text-wrap: balance; color: var(--ink); }
.shell { width: min(1180px, calc(100% - 3rem)); margin-inline: auto; }
.skip { position: fixed; left: 1rem; top: -5rem; z-index: 100; background: var(--ink); color: var(--paper); padding: .7rem 1rem; border-radius: .4rem; text-decoration: none; }
.skip:focus { top: 1rem; }

/* header */
header.site { position: sticky; top: 0; z-index: 30; background: color-mix(in oklab, var(--paper) 82%, transparent); backdrop-filter: blur(12px); border-bottom: 1px solid var(--line); }
.nav { display: flex; align-items: center; gap: .9rem; min-height: 3.75rem; }
.brand { display: inline-flex; align-items: baseline; gap: .5rem; text-decoration: none; color: var(--ink); font: 700 1.05rem/1 var(--sans); }
.brand a { text-decoration: none; }
.brand a:hover { text-decoration: underline; text-decoration-color: var(--line); }
.brand .by { color: var(--soft); font: 400 .9rem/1 var(--sans); }
.brand .by a { color: inherit; }
.nav-links { display: flex; align-items: center; gap: .1rem; margin-left: 1.1rem; font-size: .875rem; }
.nav-links a { padding: .34rem .55rem; border-radius: .4rem; color: var(--soft); text-decoration: none; }
.nav-links a:hover { color: var(--ink); }
.nav-links a[aria-current] { color: var(--ink); }
.nav-end { display: flex; align-items: center; gap: .75rem; margin-left: auto; font-size: .875rem; }
.nav-end a:not(.icon-links a) { color: var(--soft); text-decoration: none; }
.nav-end a:hover { color: var(--ink); }
.ext { font-size: .75em; opacity: .5; }
.theme-toggle { display: inline-flex; padding: .25rem; border: 0; border-radius: .4rem; background: none; color: var(--soft); cursor: pointer; transition: color .14s ease; }
.theme-toggle:hover { color: var(--ink); }
.theme-toggle .ti { display: none; }
:root:not([data-pref]) .theme-toggle { display: none; }
:root[data-pref="system"] .ti-monitor, :root[data-pref="dark"] .ti-moon, :root[data-pref="light"] .ti-sun { display: block; }

/* controls */
.control {
  display: inline-flex; align-items: center; gap: .5rem;
  padding: .62rem .85rem; border-radius: .6rem;
  border: 1px solid var(--line); background: var(--raise); color: var(--ink);
  font: 500 .9rem/1.15 var(--sans); text-decoration: none;
  transition: background .14s ease, border-color .14s ease;
}
button.control { cursor: pointer; }
.control:hover { background: color-mix(in oklab, var(--raise) 80%, var(--ink) 4%); }
.control code { font: .88rem/1 var(--mono); background: none; padding: 0; }
.control .glyph { color: var(--soft); }
.control--solid { background: var(--ink); color: var(--paper); border-color: transparent; font-weight: 550; }
.control--solid:hover { background: color-mix(in oklab, var(--ink) 88%, var(--paper)); }
.control--solid .glyph { color: inherit; opacity: .7; }

/* sections */
.section { padding-block: clamp(3.5rem, 7vw, 6rem); scroll-margin-top: 4.5rem; }
.section.band { background: var(--band); border-block: 1px solid var(--line-soft); }
.glyph { flex: none; }
.section h2 { margin: 0; font: 650 clamp(1.4rem, 2.6vw, 1.85rem)/1.2 var(--sans); letter-spacing: -.02em; max-width: 22ch; }
.lede { margin: .6rem 0 0; max-width: 68ch; color: var(--body); font-size: 1rem; text-wrap: pretty; }
.lede code, .note code, .annots code, .columns code, .q code, .footnote code, .steps code, .card code {
  font-size: .9em; color: var(--ink); background: var(--raise); padding: .1em .32em; border-radius: .28rem;
}
.caption { margin: .75rem 0 0; color: var(--soft); font: .76rem/1.5 var(--mono); text-wrap: pretty; }
.footnote { margin: 1.6rem 0 0; max-width: 78ch; color: var(--soft); font-size: .88rem; text-wrap: pretty; }
.more { margin: 1.9rem 0 0; }

/* hero */
/* No bottom padding: the first capability section brings its own, and starts above the fold. */
.hero { padding-block: clamp(2.6rem, 4.4vw, 4rem) 0; }
.mark-lg { display: grid; place-items: center; width: 44px; height: 44px; margin-bottom: 1.4rem; border-radius: .8rem; background: var(--raise); border: 1px solid var(--line); color: var(--ink); }
.hero h1 { margin: 0; font: 700 clamp(2.6rem, 6vw, 4.2rem)/1.03 var(--sans); letter-spacing: -.04em; max-width: 16ch; }
.hero .lede { margin-top: 1.2rem; max-width: 58ch; font-size: clamp(1.05rem, 1.6vw, 1.2rem); line-height: 1.55; }
.action { display: flex; flex-wrap: wrap; align-items: center; gap: .6rem; margin-top: 1.8rem; }
.install { min-width: 0; gap: .6rem; }
.install .glyph:last-child { color: var(--soft); }
.install code { overflow-wrap: anywhere; }
.agents { position: relative; }
.agents > summary { list-style: none; cursor: pointer; }
.agents > summary::-webkit-details-marker { display: none; }
/* The open list floats over the page, so opening it never reflows the action row. */
.agents ul { position: absolute; z-index: 5; top: calc(100% + .5rem); left: 0; min-width: min(24rem, 78vw); margin: 0; padding: .5rem; list-style: none; border: 1px solid var(--line); border-radius: .6rem; background: var(--raise); font-size: .86rem; }
.agents li + li { margin-top: .15rem; }
.agents li a, .agents li button { display: block; width: 100%; text-align: left; border: 0; background: none; font: inherit; padding: .3rem .45rem; border-radius: .4rem; color: var(--body); text-decoration: none; }
.agents li a:hover, .agents li button:hover { color: var(--ink); background: color-mix(in oklab, var(--raise) 70%, var(--ink) 6%); }
.version { margin: 1.15rem 0 0; color: var(--soft); font-size: .85rem; }

/* code panel */
.panel { margin: 0; border: 1px solid var(--line); border-radius: .7rem; background: var(--paper); overflow: hidden; }
.p-bar { display: flex; align-items: center; gap: .45rem; padding: .58rem .85rem; background: var(--band); border-bottom: 1px solid var(--line-soft); font: .8rem/1.4 var(--mono); color: var(--ink); }
.p-bar code { overflow-wrap: anywhere; }
.p-dollar { color: var(--soft); }
.p-tag { margin-left: auto; flex: none; padding: .18rem .42rem; border-radius: .3rem; background: var(--raise); color: var(--soft); font-size: .72rem; letter-spacing: .02em; }
.p-body { margin: 0; padding: .85rem .95rem 1rem; overflow-x: auto; font: .8rem/1.6 var(--mono); color: var(--body); }
.t-prompt { color: var(--soft); }
.t-pass { color: var(--green); font-weight: 600; }
.t-fail { color: var(--red); font-weight: 600; }
.t-warn { color: var(--amber); font-weight: 600; }
.t-note { color: var(--accent); font-weight: 600; }
.t-handle { color: var(--accent); }

/* steps */
.steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 2rem; margin: 1.6rem 0 0; padding: 0; list-style: none; }
.steps li { display: flex; flex-direction: column; min-width: 0; border-top: 1px solid var(--line); padding-top: 1rem; }
.step-n { display: block; margin-bottom: .7rem; color: var(--soft); font: 600 .72rem/1 var(--mono); letter-spacing: .1em; }
.steps h3 { margin: 0 0 .5rem; font: 600 1.02rem/1.35 var(--sans); }
.steps p { margin: 0; color: var(--body); font-size: .93rem; text-wrap: pretty; }
.step-cmd { margin-top: auto !important; padding: .5rem .65rem; border: 1px solid var(--line); border-radius: .45rem; background: var(--raise); font: .78rem/1.4 var(--mono); color: var(--ink) !important; overflow-x: auto; }
.step-cmd span { color: var(--soft); }

/* split */
.split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr); gap: clamp(2rem, 4vw, 3.5rem); margin-top: 1.6rem; align-items: start; }
.split.wide-left { grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); }
.notes { display: grid; gap: 1.5rem; }
.note h3 { margin: 0 0 .35rem; font: 600 1rem/1.35 var(--sans); }
.note p { margin: 0; color: var(--body); font-size: .94rem; text-wrap: pretty; }
.stack .p-body { white-space: pre-wrap; overflow-wrap: anywhere; }
.stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; align-content: start; position: sticky; top: 5.5rem; }

/* cards */
/* subgrid keeps the eyebrow, title and prose on one line across the three cards, whatever the
   panel above them costs. */
.cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); grid-template-rows: auto auto auto auto; column-gap: 1.6rem; row-gap: 0; margin-top: 1.6rem; }
.card { display: grid; grid-row: span 4; grid-template-columns: minmax(0, 1fr); grid-template-rows: subgrid; align-content: start; gap: 0; }
.card h3 { margin: 0 0 .45rem; font: 600 1rem/1.35 var(--sans); }
.card p:last-child { margin: 0; color: var(--body); font-size: .92rem; text-wrap: pretty; }
.card .p-body { white-space: pre-wrap; overflow-wrap: anywhere; font-size: .74rem; }

/* annotated */
.annots { margin: 0; padding: 0; list-style: none; display: grid; gap: 1.4rem; align-content: start; }
.annots li { display: flex; gap: .85rem; color: var(--body); font-size: .94rem; text-wrap: pretty; }
.annots strong { color: var(--ink); font-weight: 600; }
.annot-n { flex: none; display: grid; place-items: center; width: 1.45rem; height: 1.45rem; border-radius: 99px; border: 1px solid var(--line); background: var(--raise); color: var(--soft); font: 600 .74rem/1 var(--mono); }

/* tiles */
.tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(13.5rem, 1fr)); gap: .6rem; margin-top: 1.6rem; }
.tile { display: flex; align-items: center; gap: .6rem; padding: .7rem .8rem; border: 1px solid var(--line); border-radius: .6rem; background: var(--raise); }
.tile-mark { flex: none; display: grid; place-items: center; width: 1.75rem; height: 1.75rem; border-radius: .4rem; background: var(--band); color: var(--soft); font: 600 .63rem/1 var(--mono); }
.tile-name { font-size: .92rem; font-weight: 500; }
.badge { margin-left: auto; flex: none; padding: .2rem .42rem; border-radius: .3rem; font: 600 .65rem/1 var(--mono); letter-spacing: .06em; text-transform: uppercase; }
.badge.deep { color: var(--green); background: color-mix(in oklab, var(--green) 14%, transparent); }
.badge.outline { color: var(--soft); background: var(--band); }

/* stats */
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(17rem, 1fr)); gap: .6rem; margin: 1.6rem 0 1rem; }
.stat { padding: .95rem 1rem; border: 1px solid var(--line); border-radius: .6rem; background: var(--raise); }
.stat-v { display: block; font: 600 1.5rem/1.15 var(--sans); letter-spacing: -.03em; }
.stat-l { display: block; margin-top: .3rem; color: var(--soft); font-size: .83rem; }

/* columns */
.columns { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: clamp(1.5rem, 3vw, 3rem); margin-top: 1.6rem; }
.col-head { display: flex; align-items: baseline; margin: 0 0 .2rem; padding-bottom: .55rem; border-bottom: 1px solid var(--line); color: var(--soft); font: 600 .72rem/1.2 var(--mono); letter-spacing: .08em; text-transform: uppercase; }
.col-n { margin-left: auto; }
.columns ul { margin: 0; padding: 0; list-style: none; }
.columns li { padding: .7rem 0; border-bottom: 1px solid var(--line-soft); color: var(--body); font-size: .93rem; }
.columns li:last-child { border-bottom: 0; }

/* questions */
.qa { margin-top: 1.6rem; border-top: 1px solid var(--line); }
.q { border-bottom: 1px solid var(--line); }
.q > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 1rem; padding: 1.05rem 0; font: 500 1rem/1.4 var(--sans); }
.q > summary::-webkit-details-marker { display: none; }
.q-mark { margin-left: auto; flex: none; position: relative; width: .8rem; height: .8rem; }
.q-mark::before, .q-mark::after { content: ""; position: absolute; inset: 50% 0 auto; height: 1.5px; background: var(--soft); }
.q-mark::after { transform: rotate(90deg); }
.q[open] .q-mark::after { display: none; }
.q > p { margin: -.2rem 0 1.2rem; max-width: 74ch; color: var(--body); font-size: .95rem; text-wrap: pretty; }

/* reference page */
.docs { display: grid; grid-template-columns: 14rem minmax(0, 1fr); gap: clamp(2rem, 4vw, 4rem); margin-top: 3rem; align-items: start; }
.toc { position: sticky; top: 5.5rem; padding-right: 1rem; border-right: 1px solid var(--line); }
.toc p { margin: 0 0 .6rem; color: var(--soft); font: 600 .72rem/1.2 var(--mono); letter-spacing: .08em; text-transform: uppercase; }
.toc a { display: block; padding: .28rem 0; color: var(--soft); font-size: .88rem; text-decoration: none; text-wrap: pretty; }
.toc a:hover { color: var(--ink); }
.doc-section { padding-block: 2.8rem; border-top: 1px solid var(--line-soft); scroll-margin-top: 5.5rem; }
.doc-section:first-child { padding-top: 0; border-top: 0; }
.doc-section > h2 code, .toc code { background: none; padding: 0; color: inherit; font-size: .95em; }
.doc-section > h2 { margin: 0 0 1.3rem; font: 650 clamp(1.35rem, 2.4vw, 1.7rem)/1.2 var(--sans); }
.prose { max-width: 80ch; }
.prose p, .prose li { color: var(--body); text-wrap: pretty; }
.prose p { margin: 0 0 1rem; }
.prose strong { color: var(--ink); }
.prose h3.sub { margin: 2.2rem 0 .8rem; font: 600 1.02rem/1.35 var(--sans); }
.prose h4.sub { margin: 1.6rem 0 .6rem; font: 600 .95rem/1.35 var(--sans); }
.prose .panel { margin: 1.2rem 0; }
.prose code { background: var(--raise); color: var(--ink); padding: .12em .35em; border-radius: .28rem; font-size: .88em; }
.prose pre code, .prose .p-bar code { background: none; padding: 0; color: inherit; }
.prose blockquote { margin: 1.2rem 0; padding-left: 1rem; border-left: 2px solid var(--line); }
.table-wrap { margin: 1.3rem 0; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; min-width: 34rem; font-size: .88rem; }
th, td { padding: .6rem .8rem; border-bottom: 1px solid var(--line-soft); text-align: left; vertical-align: top; }
th { color: var(--soft); font: 600 .72rem/1.3 var(--mono); letter-spacing: .08em; text-transform: uppercase; }
td { color: var(--body); }
td:first-child { font-family: var(--mono); font-size: .92em; }
tr:last-child td { border-bottom: 0; }

footer.site { border-top: 1px solid var(--line); padding-block: 3rem 3.5rem; color: var(--soft); font-size: .87rem; }
.credit { margin: 0 0 2.2rem; max-width: 60ch; color: var(--soft); }
.cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: 1.8rem; }
.cols h2 { margin: 0 0 .7rem; color: var(--ink); font: 600 .85rem/1.3 var(--sans); }
.cols ul { margin: 0; padding: 0; list-style: none; }
.cols li { margin-bottom: .35rem; }
.cols a { color: var(--soft); font-size: .85rem; text-decoration: none; }
.cols a:hover { color: var(--ink); }
.copyright { display: flex; flex-wrap: wrap; align-items: center; gap: .8rem 1.5rem; margin-top: 2.6rem; padding-top: 1.4rem; border-top: 1px solid var(--line-soft); font-size: .8rem; }
.icon-links { display: flex; align-items: center; gap: .35rem; }
.icon-links a { display: inline-flex; padding: .25rem; border-radius: .4rem; color: var(--soft); text-decoration: none; }
.icon-links a:hover { color: var(--ink); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

/* flow diagrams: boxes joined by labelled arrows */
/* diagrams: each box, its arrow and its label share one hue (--tone) */
.flow { display: flex; align-items: stretch; margin-top: 1.8rem; }
.flow-stage { --tint: color-mix(in oklab, var(--tone) 9%, var(--raise)); flex: 1 1 0; min-width: 0; padding: 1rem 1.05rem 1.1rem; border: 1px solid color-mix(in oklab, var(--tone) 45%, var(--line)); border-radius: .8rem; background: var(--tint); }
.flow-stage h3 { display: flex; align-items: center; gap: .55rem; margin: 0 0 .7rem; font: 600 1rem/1.3 var(--sans); }
.d-icon { display: inline-grid; place-items: center; flex: none; width: 1.9rem; height: 1.9rem; border-radius: .5rem; color: var(--tone); background: color-mix(in oklab, var(--tone) 18%, transparent); }
.flow-stage ul { margin: 0; padding: 0; list-style: none; display: grid; gap: .5rem; }
.flow-stage li { position: relative; padding-left: .95rem; color: var(--body); font-size: .87rem; line-height: 1.45; text-wrap: pretty; }
.flow-stage li::before { content: ""; position: absolute; left: 0; top: .55em; width: .38rem; height: .38rem; border-radius: 50%; background: var(--tone); }
.flow-stage ul.lanes { gap: .4rem; }
.lanes li { padding: .42rem .6rem; border: 1px solid color-mix(in oklab, var(--tone) 50%, transparent); border-radius: .5rem; background: color-mix(in oklab, var(--tone) 12%, var(--raise)); color: var(--ink); }
.lanes li::before { display: none; }
.flow-stage li code, .g-group code, .fig-l code { font-size: .92em; }
.flow-edge { flex: 0 0 8.6rem; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .55rem; padding: 0 .45rem; text-align: center; }
.flow-arrow { position: relative; display: block; width: 100%; height: 2px; border-radius: 2px; background: var(--tone); overflow: visible; }
.flow-arrow::after { content: ""; position: absolute; right: -2px; top: -5px; border: 6px solid transparent; border-left: 9px solid var(--tone); border-right: 0; }
.flow-arrow::before { content: ""; position: absolute; top: -3px; left: 0; width: 8px; height: 8px; border-radius: 50%; background: var(--tone); animation: travel 2.6s linear infinite; }
@keyframes travel { from { left: 0; opacity: 0; } 15% { opacity: 1; } 85% { opacity: 1; } to { left: calc(100% - 10px); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .flow-arrow::before { display: none; } }
.flow-label { padding: .25rem .55rem; border: 1px solid color-mix(in oklab, var(--tone) 40%, transparent); border-radius: .5rem; background: color-mix(in oklab, var(--tone) 12%, var(--paper)); color: var(--ink); font: .72rem/1.35 var(--mono); }
/* Box centres: each stage is (100% - edges) / n wide, so its centre is half that in from the edge. */
.flow-return { position: relative; height: 1.8rem; margin: 0 calc((100% - (var(--n) - 1) * 8.6rem) / var(--n) / 2); border: 2px dashed var(--accent); border-top: 0; border-radius: 0 0 1rem 1rem; }
.flow-return::before { content: ""; position: absolute; left: -7px; top: -9px; border: 6px solid transparent; border-bottom: 9px solid var(--accent); border-top: 0; }
.flow-loop { margin: .7rem 0 0; color: var(--body); font-size: .92rem; text-align: center; }
.flow-loop span { color: var(--accent); margin-right: .25rem; }
.flow + .caption, .flow-loop + .caption, .graph + .caption { margin-top: .8rem; }

/* note kinds */
.note.toned .kind { display: inline-block; padding: .12rem .55rem; border-radius: 99px; color: var(--tone); background: color-mix(in oklab, var(--tone) 15%, transparent); border: 1px solid color-mix(in oklab, var(--tone) 40%, transparent); font-size: .85rem; }

/* benchmark figures */
.figures { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: .7rem; margin-top: 1.8rem; }
.fig { padding: 1.1rem 1.15rem; border: 1px solid color-mix(in oklab, var(--tone) 35%, var(--line)); border-radius: .8rem; background: color-mix(in oklab, var(--tone) 6%, var(--raise)); }
.fig p { margin: 0; }
.fig-v { color: var(--tone); font: 650 2.2rem/1.05 var(--sans); letter-spacing: -.035em; }
.fig-l { margin-top: .45rem !important; color: var(--body); font-size: .9rem; line-height: 1.45; }
.bars { display: grid; gap: .4rem; margin-top: .85rem; padding-top: .75rem; border-top: 1px solid var(--line-soft); }
.bar { display: grid; grid-template-columns: 4.6rem minmax(0, 1fr) auto; align-items: center; gap: .55rem; font: .74rem/1.2 var(--mono); color: var(--soft); }
.bar-t { height: .5rem; border-radius: 99px; background: var(--line-soft); overflow: hidden; }
.bar-t span { display: block; height: 100%; border-radius: 99px; }
.bar-with .bar-t span { background: var(--tone); }
.bar-without .bar-t span { background: var(--soft); opacity: .55; }
.bar-with .bar-v { color: var(--ink); }

/* graph diagram: groups on either side of one function, each joined to it by a line in its hue */
.graph { --gap: 2.8rem; --stack: .7rem; display: grid; grid-template-columns: minmax(0, 1fr) minmax(10rem, 13rem) minmax(0, 1fr); gap: 0 var(--gap); align-items: center; margin-top: 1.8rem; }
/* Groups on a side share one height, so the bus can run from the first group's middle to the last's. */
.g-side { position: relative; display: grid; grid-auto-rows: 1fr; gap: var(--stack); }
.g-side::after { content: ""; position: absolute; top: calc((100% - (var(--k) - 1) * var(--stack)) / var(--k) / 2); bottom: calc((100% - (var(--k) - 1) * var(--stack)) / var(--k) / 2); width: 2px; background: var(--line); }
.g-side.left::after { left: calc(100% + var(--gap) / 2 - 1px); }
.g-side.right::after { right: calc(100% + var(--gap) / 2 - 1px); }
.g-group { position: relative; padding: .8rem .95rem; border: 1px solid color-mix(in oklab, var(--tone) 45%, var(--line)); border-radius: .7rem; background: color-mix(in oklab, var(--tone) 8%, var(--raise)); }
.g-group::after { content: ""; position: absolute; top: 50%; width: calc(var(--gap) / 2); height: 2px; margin-top: -1px; background: var(--tone); }
.g-group::before { content: ""; position: absolute; top: 50%; width: 9px; height: 9px; margin-top: -4.5px; border-radius: 50%; background: var(--tone); z-index: 1; }
.g-left::after { left: 100%; }
.g-left::before { left: calc(100% + var(--gap) / 2 - 4.5px); }
.g-right::after { right: 100%; }
.g-right::before { right: calc(100% + var(--gap) / 2 - 4.5px); }
.g-center { position: relative; }
.g-center::before, .g-center::after { content: ""; position: absolute; top: 50%; width: calc(var(--gap) / 2 + 2px); height: 2px; margin-top: -1px; background: var(--line); }
.g-center::before { right: calc(100% + 2px); }
.g-center::after { left: calc(100% + 2px); }
.g-edge { display: inline-block; margin: 0 0 .5rem; padding: .1rem .5rem; border-radius: 99px; color: var(--tone); background: color-mix(in oklab, var(--tone) 15%, transparent); font: 600 .72rem/1.4 var(--mono); }
.g-group ul { margin: 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: .35rem; }
.g-group li { font-size: .84rem; }
.g-group li code { display: inline-block; padding: .12rem .45rem; border-radius: .35rem; background: color-mix(in oklab, var(--tone) 10%, var(--paper)); border: 1px solid color-mix(in oklab, var(--tone) 25%, transparent); }
.g-center { display: flex; flex-direction: column; align-items: center; gap: .3rem; padding: 1.4rem 1rem; border: 2px solid var(--accent); border-radius: .9rem; background: color-mix(in oklab, var(--accent) 12%, var(--paper)); outline: 6px solid color-mix(in oklab, var(--accent) 14%, transparent); text-align: center; }
.g-kind { color: var(--accent); font: .72rem/1 var(--mono); }
.g-name { font: 650 1.35rem/1.1 var(--mono); }
.g-detail { color: var(--soft); font-size: .8rem; }

/* screenshots */
.shot { margin: 0; }
.shot img { display: block; width: 100%; height: auto; border: 1px solid var(--line); border-radius: .7rem; background: var(--paper); }
.shot-row { margin-top: 2rem; }
.split.shot-split { grid-template-columns: minmax(0, .75fr) minmax(0, 1.6fr); }
@media (max-width: 1000px) {
  .graph { grid-template-columns: minmax(0, 1fr); gap: .7rem; }
  .g-center { order: -1; }
  .g-group::after, .g-group::before, .g-side::after, .g-center::before, .g-center::after { display: none; }
  .split.shot-split { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 820px) {
  .flow { flex-direction: column; }
  .flow-edge { flex: none; flex-direction: row; justify-content: flex-start; padding: .45rem 0 .45rem 1.2rem; text-align: left; }
  .flow-arrow { width: 2px; height: 1.8rem; flex: none; }
  .flow-arrow::after { right: auto; left: -5px; top: auto; bottom: -2px; border: 6px solid transparent; border-top: 9px solid var(--tone); border-bottom: 0; }
  .flow-arrow::before { display: none; }
  .flow-return { display: none; }
  .flow-loop { text-align: left; }
}
@media (max-width: 1000px) {
  .split, .split.wide-left { grid-template-columns: minmax(0, 1fr); }
  .stack { position: static; }
  .steps, .cards, .columns { grid-template-columns: minmax(0, 1fr); gap: 1.8rem; }
  .cards { grid-template-rows: none; row-gap: 1.8rem; }
  .card { grid-row: auto; grid-template-rows: none; }
  .hero h1, .section h2 { max-width: none; }
  .docs { grid-template-columns: minmax(0, 1fr); gap: 2rem; }
  .toc { position: static; padding: 0 0 1.4rem; border-right: 0; border-bottom: 1px solid var(--line); columns: 2; }
}
@media (max-width: 720px) {
  .nav-links { display: none; }
}
@media (max-width: 620px) {
  .shell { width: calc(100% - 2rem); }
  .nav-end .hide-sm { display: none; }
  .toc { columns: 1; }
  .hero h1 { font-size: 2.6rem; }
  .action { flex-direction: column; align-items: stretch; }
  .install { justify-content: flex-start; }
  .action > * { justify-content: center; }
  .agents ul { position: static; min-width: 0; margin-top: .5rem; }
  .agents > summary { width: 100%; }
  .p-body { font-size: .72rem; }
}
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } .control, .theme-toggle { transition: none; } }
`;

/** The reference page's filename; the landing page links to it and it links back. */
export const REFERENCE = "reference.html";

export interface Options {
  version: string;
  repo: string;
  /** Overrides the landing page's composition. Tests use it; the build does not. */
  page?: Page;
}

/**
 * Page-relative links stay out of the content model: it writes `repo`, or `reference#anchor`, and
 * the renderer decides where those actually live.
 */
/**
 * A page's absolute URL under the origin the content model names. `vercel.json` sets `cleanUrls`,
 * so the canonical form of a page drops `.html`, and `index.html` is the origin itself — which is
 * the URL people actually paste, and the one an unfurl should resolve to.
 */
export const url = (opts: Options, path: string): string => {
  const origin = (opts.page ?? PAGE).origin.replace(/\/$/, "");
  if (path === "index.html") return `${origin}/`;
  return `${origin}/${path.replace(/\.html$/, "")}`;
};

const link = (href: string, opts: Options): string =>
  href === "repo" ? opts.repo : href === "reference" || href.startsWith("reference#") ? REFERENCE + href.slice("reference".length) : href;

/**
 * Head metadata and the JSON-LD, written once from the content model. `canonical` is the page's own
 * URL under `PAGE.origin`, so the built site and the agent-readable files agree about where it lives.
 */
/**
 * The two inline scripts. Both are optional: without them the page is dark, follows the OS through
 * the media query, and the toggle and copy controls stay out of the way. The boot script runs in
 * the head, before the stylesheet, so a stored theme never flashes the other one.
 */
const BOOT_SCRIPT = `(function () {
  var KEY = "sgx-theme", root = document.documentElement, light = matchMedia("(prefers-color-scheme: light)");
  function pref() {
    try { var v = localStorage.getItem(KEY); return v === "dark" || v === "light" ? v : "system"; } catch (e) { return "system"; }
  }
  function apply() {
    var p = pref();
    root.dataset.pref = p;
    root.dataset.theme = p === "system" ? (light.matches ? "light" : "dark") : p;
  }
  window.sgxTheme = { key: KEY, apply: apply };
  apply();
  light.addEventListener("change", apply);
})();`;
const HANDLER_SCRIPT = `(function () {
  var order = ["system", "dark", "light"], root = document.documentElement, t = document.getElementById("theme-toggle");
  function name() { var n = "Theme: " + root.dataset.pref + ". Click to change"; t.setAttribute("aria-label", n); t.title = n; }
  if (t && window.sgxTheme) {
    name();
    t.addEventListener("click", function () {
      var next = order[(order.indexOf(root.dataset.pref) + 1) % order.length];
      try { localStorage.setItem(window.sgxTheme.key, next); } catch (e) {}
      window.sgxTheme.apply();
      name();
    });
  }
  function copy(text, el) {
    navigator.clipboard.writeText(text).then(function () {
      el.setAttribute("data-state", "copied");
      setTimeout(function () { el.removeAttribute("data-state"); }, 1400);
    }).catch(function () {});
  }
  document.addEventListener("click", function (e) {
    var el = e.target.closest("[data-copy],[data-copy-url]");
    if (!el) return;
    if (el.dataset.copy) return copy(el.dataset.copy, el);
    e.preventDefault();
    fetch(el.dataset.copyUrl).then(function (r) { return r.text(); }).then(function (x) { copy(x, el); });
  });
})();`;

const DOCUMENT = (title: string, description: string, body: string, opts: Options, path: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<meta name="description" content="${escape(description)}">
<meta property="og:title" content="${escape(title)}">
<meta property="og:description" content="${escape(description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="sgx">
<meta property="og:url" content="${escape(url(opts, path))}">
<meta name="twitter:card" content="summary_large_image">
<meta property="og:image" content="${escape(url(opts, "og.png"))}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:type" content="image/png">
<meta property="og:image:alt" content="${escape(`${(opts.page ?? PAGE).hero.headline} — ${(opts.page ?? PAGE).tagline}`)}">
<meta name="twitter:image" content="${escape(url(opts, "og.png"))}">
<link rel="canonical" href="${escape(url(opts, path))}">
<meta name="theme-color" content="#060606" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#fcfcfc" media="(prefers-color-scheme: light)">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%231c1c1c'/%3E%3Cg fill='none' stroke='%23fff' stroke-width='2'%3E%3Ccircle cx='10' cy='10' r='3'/%3E%3Ccircle cx='22' cy='16' r='3'/%3E%3Ccircle cx='10' cy='23' r='3'/%3E%3Cpath d='M13 11.6 19 14.4M13 21.4 19 18.6'/%3E%3C/g%3E%3C/svg%3E">
<script>
${BOOT_SCRIPT}
</script>
<style>${CSS}</style>
<script type="application/ld+json">${JSON.stringify({
  "@context": "https://schema.org",
  "@type": "SoftwareSourceCode",
  name: "sgx",
  description,
  url: url(opts, path),
  codeRepository: opts.repo,
  applicationCategory: "DeveloperApplication",
  softwareVersion: opts.version,
  programmingLanguage: "TypeScript",
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
})}</script>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
${body}
<script>
${HANDLER_SCRIPT}
</script>
</body>
</html>
`;

/** Both pages carry the same header and footer, so moving between them changes only the content. */
/**
 * One inline SVG per `Social.icon`. Icons are markup, so they live with the renderer; which ones the
 * footer shows, and where they point, is content. Paths are the brands' own marks (simple-icons, CC0);
 * the globe is drawn here.
 */
const BRAND: Record<Exclude<Social["icon"], "text">, string> = {
  discord: `<path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/>`,
  x: `<path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z"/>`,
  github: `<path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/>`,
  linkedin: `<path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286ZM5.337 7.433a2.062 2.062 0 1 1 0-4.124 2.062 2.062 0 0 1 0 4.124Zm1.782 13.019H3.555V9h3.564v11.452ZM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.225 0Z"/>`,
};

/**
 * The page's own glyphs: one stroked path set, drawn on a 24 grid at 1.7 weight so they sit at the
 * same optical weight as the type beside them. Section and card eyebrows name one of these.
 */
const GLYPHS: Record<IconName, string> = {
  search: `<circle cx="11" cy="11" r="6.6"/><path d="m16.2 16.2 4.3 4.3"/>`,
  file: `<path d="M13 2.8H6.6v18.4h10.8V7.2Z"/><path d="M13 2.8v4.4h4.4"/><path d="M9.4 12.6h5.2M9.4 16.4h5.2"/>`,
  expand: `<path d="M14.4 3.2h6.4v6.4M9.6 20.8H3.2v-6.4M20.8 3.2l-7.2 7.2M3.2 20.8l7.2-7.2"/>`,
  layers: `<path d="m12 2.9 9 4.4-9 4.4-9-4.4Z"/><path d="m3 12 9 4.4 9-4.4M3 16.6 12 21l9-4.4"/>`,
  gauge: `<path d="M3.4 17.4a9 9 0 1 1 17.2 0"/><path d="m12 17 4.2-5.4"/><circle cx="12" cy="17.8" r="1.1"/>`,
  shield: `<path d="M12 2.8 19.6 5.6v5.8c0 4.7-3.2 7.9-7.6 9.6-4.4-1.7-7.6-4.9-7.6-9.6V5.6Z"/><path d="m8.9 11.9 2.2 2.2 4-4.2"/>`,
  radius: `<circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="5.6"/><circle cx="12" cy="12" r="9.2"/>`,
  spark: `<path d="m11 3.4 1.7 4.4 4.4 1.7-4.4 1.7L11 15.6 9.3 11.2 4.9 9.5l4.4-1.7Z"/><path d="m17.6 14.6.9 2.2 2.2.9-2.2.9-.9 2.2-.9-2.2-2.2-.9 2.2-.9Z"/>`,
  code: `<path d="M8.6 8 4.2 12l4.4 4M15.4 8l4.4 4-4.4 4M13.6 4.6l-3.2 14.8"/>`,
  grid: `<path d="M4 4.4h6v6H4zM14 4.4h6v6h-6zM4 13.6h6v6H4zM14 13.6h6v6h-6z"/>`,
  folders: `<path d="M3.2 7.6h5.3l2 2.6h10.3v9.6H3.2Z"/><path d="M3.2 7.6V4.8h4.4l2 2.8"/>`,
  bolt: `<path d="M13.4 2.6 5.2 13.4h5.6l-.2 8 8.2-10.8h-5.6Z"/>`,
  scale: `<path d="M12 3.4v17.2M7 20.6h10M5 8.4l7-2.4 7 2.4"/><path d="M5 8.4 2.6 14h4.8ZM19 8.4 16.6 14h4.8Z"/>`,
  help: `<circle cx="12" cy="12" r="9.2"/><path d="M9.5 9.4a2.6 2.6 0 1 1 3.3 3.2c-.6.2-1 .8-1 1.5v.3"/><circle cx="11.8" cy="17.2" r="1" fill="currentColor" stroke="none"/>`,
  terminal: `<path d="M3.2 5.2h17.6v13.6H3.2Z"/><path d="m7 10 2.6 2L7 14M12.8 15h4.2"/>`,
  repeat: `<path d="M4 11.2a8 8 0 0 1 13.4-5.4l2.6 2.4"/><path d="M20 12.8a8 8 0 0 1-13.4 5.4L4 15.8"/><path d="M20.4 3.6v4.6h-4.6M3.6 20.4v-4.6h4.6"/>`,
  signature: `<path d="M3.6 17.4c3.2 0 3.6-9.6 6.4-9.6 2 0 1.2 7.2 3.2 7.2 1.4 0 1.8-3.4 3.4-3.4 1.2 0 1.4 2 3.8 2"/><path d="M3.6 20.6h16.8"/>`,
  book: `<path d="M4 4.4h5.2c1.5 0 2.8 1.1 2.8 2.6v12c0-1.2-1.1-2.2-2.4-2.2H4Z"/><path d="M20 4.4h-5.2c-1.5 0-2.8 1.1-2.8 2.6v12c0-1.2 1.1-2.2 2.4-2.2H20Z"/>`,
  copy: `<rect x="9" y="9" width="11.4" height="11.4" rx="2.2"/><path d="M15.4 5.6a2.2 2.2 0 0 0-2.2-2.2H5.8a2.4 2.4 0 0 0-2.4 2.4v7.4a2.2 2.2 0 0 0 2.2 2.2"/>`,
  chevron: `<path d="m8.4 5.6 6.4 6.4-6.4 6.4"/>`,
  download: `<path d="M12 3.6v11.2"/><path d="m7.4 10.4 4.6 4.4 4.6-4.4"/><path d="M4 19.4h16"/>`,
  activity: `<path d="M2.8 12.4h4l2.6-6.8 4.2 12.8 2.6-6h4.8"/>`,
  trend: `<path d="M3.2 16.8 9 10.6l3.6 3.4 7.6-7.8"/><path d="M15.6 6.2h4.8v4.8"/>`,
  sun: `<circle cx="12" cy="12" r="3.8"/><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7"/>`,
  moon: `<path d="M20 14.2A8.2 8.2 0 0 1 9.8 4 8.2 8.2 0 1 0 20 14.2Z"/>`,
  monitor: `<rect x="3" y="4.4" width="18" height="12.2" rx="2"/><path d="M8.6 20.4h6.8M12 16.6v3.8"/>`,
  "pull-request": `<circle cx="6.4" cy="5.6" r="2.6"/><circle cx="6.4" cy="18.4" r="2.6"/><circle cx="17.6" cy="18.4" r="2.6"/><path d="M6.4 8.2v7.6M17.6 15.8V9.6l-3.4-3.4h-2.8"/><path d="m13.4 3.8-2 2.4 2 2.4"/>`,
};

/**
 * The product mark: the graph sgx keeps, three nodes and the edges between them, in a raised tile
 * above the H1. It is the only decorative element on the page, and the favicon is the same drawing.
 */
const MARK = `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="6.4" cy="6.4" r="2.6"/><circle cx="17.6" cy="11.4" r="2.6"/><circle cx="6.4" cy="17.6" r="2.6"/><path d="m8.8 7.5 6.4 2.8M8.8 16.5l6.4-2.8"/></svg>`;

/** A stroked glyph at the size its context wants. Decorative: the text beside it carries the name. */
const glyph = (name: IconName, size = 15, cls = ""): string =>
  `<svg class="glyph${cls ? ` ${cls}` : ""}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${GLYPHS[name]}</svg>`;

/** Icon links for the header and the footer: the label is the accessible name, never visible text. */
const iconLinks = (items: Social[], opts: Options, cls: string): string =>
  `<span class="${cls}">${items
    .map(
      (i) =>
        `<a href="${escape(link(i.href, opts))}" title="${escape(i.label)}"><span class="sr-only">${escape(i.label)}</span>` +
        `<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true" focusable="false">${BRAND[i.icon as Exclude<Social["icon"], "text">]}</svg></a>`,
    )
    .join("")}</span>`;

/** An off-site link carries one mark, which is how a reader tells this site's pages from its siblings. */
const external = (href: string): string => (/^https?:/.test(href) ? ` <span class="ext" aria-hidden="true">↗</span>` : "");

function chrome(doc: Doc, opts: Options, links: { text: string; href: string }[], home: string, current: string) {
  const content = opts.page ?? PAGE;
  const headerIcons = iconLinks(
    content.social.filter((s) => s.where.includes("header") && s.icon !== "text"),
    opts,
    "icon-links",
  );
  const footerIcons = iconLinks(
    content.social.filter((s) => s.where.includes("footer") && s.icon !== "text"),
    opts,
    "icon-links",
  );
  const columns = content.footer.columns
    .map(
      (c) =>
        `<div><h2>${escape(c.heading)}</h2><ul>${c.links
          .map((l) => {
            const href = link(l.href, opts);
            return `<li><a href="${escape(href)}">${escape(l.label)}${external(href)}</a></li>`;
          })
          .join("")}</ul></div>`,
    )
    .join("");

  return {
    header: `<header class="site">
  <div class="shell nav">
    <span class="brand"><a href="${escape(home)}">${escape(doc.title)}</a></span>
    <nav class="nav-links" aria-label="Sections">
      ${links
        .map((l) => {
          const href = link(l.href, opts);
          return `<a href="${escape(href)}"${href === current ? ' aria-current="page"' : ""}>${escape(l.text)}${external(href)}</a>`;
        })
        .join("\n      ")}
    </nav>
    <div class="nav-end">
      ${headerIcons}
      <button class="theme-toggle" id="theme-toggle" type="button" aria-label="Theme: system. Click to change" title="Theme: system. Click to change">${glyph("monitor", 16, "ti ti-monitor")}${glyph("moon", 16, "ti ti-moon")}${glyph("sun", 16, "ti ti-sun")}</button>
    </div>
  </div>
</header>`,
    footer: `<footer class="site">
  <div class="shell">
    <p class="credit">${inline(content.footer.credit)}</p>
    <div class="cols">${columns}</div>
    <div class="copyright">
      <span>${escape(content.footer.copyright)}</span>
      <span>${escape(doc.title)} v${escape(opts.version)} · generated from README.md, so every command shown was really run</span>
      ${footerIcons}
    </div>
  </div>
</footer>`,
  };
}

/** The hero's lede is authored copy; its first sentence, without markup, is every page's meta description. */
const describe = (content: Page): string =>
  (content.hero.lede.split(/(?<=\.)\s+(?=[A-Z])/)[0] ?? "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/`/g, "");

export function renderPage(doc: Doc, opts: Options): string {
  const content = opts.page ?? PAGE;
  const blocks = parseBlocks([doc.intro, ...doc.sections.map((s) => s.body)].join("\n\n"));
  const hero = content.hero;

  const links = [
    { text: "Overview", href: "index.html" },
    ...content.nav,
    { text: "Reference", href: REFERENCE },
    { text: "Source", href: "repo" },
  ];
  const { header, footer } = chrome(doc, opts, links, "index.html", "index.html");

  return DOCUMENT(
    `${doc.title} — ${hero.headline}`,
    describe(content),
    `${header}

<main id="main">
  <div class="section hero">
    <div class="shell">
      <span class="mark-lg" aria-hidden="true">${MARK}</span>
      <h1>${inline(hero.headline)}</h1>
      <p class="lede">${inline(hero.lede)}</p>
      <div class="action">
        <button class="control install" type="button" data-copy="${escape(hero.install)}" aria-label="Copy install command: ${escape(hero.install)}">${glyph("terminal", 15)}<code>${escape(hero.install)}</code>${glyph("copy", 15)}</button>
        <details class="agents">
          <summary class="control">${glyph("download", 15)}<span>For agents</span>${glyph("chevron", 14)}</summary>
          <ul>${hero.agents.map((a) => `<li><a href="${escape(link(a.href, opts))}"${a.copy ? ` data-copy-url="${escape(link(a.href, opts))}"` : ""}>${inline(a.label)}</a></li>`).join("")}</ul>
        </details>
        <a class="control control--solid" href="${escape(link(hero.primary.href, opts))}">${glyph(hero.primary.icon, 15)}<span>${escape(hero.primary.text)}</span></a>
      </div>
      <p class="version">Currently v${escape(opts.version)} · ${escape(content.tagline)}</p>
    </div>
  </div>

${content.sections.map((s, i) => renderSection(s, blocks, i, opts)).join("\n")}
</main>

${footer}`,
    opts,
    "index.html",
  );
}

/** The README on a page of its own: a sticky contents column and every section, open. */
export function renderReference(doc: Doc, opts: Options): string {
  const content = opts.page ?? PAGE;
  const blocks = parseBlocks([doc.intro, ...doc.sections.map((s) => s.body)].join("\n\n"));
  const { header, footer } = chrome(
    doc,
    opts,
    [
      { text: "Overview", href: "index.html" },
      { text: "Reference", href: REFERENCE },
      { text: "Source", href: "repo" },
    ],
    "index.html",
    REFERENCE,
  );

  // A heading may carry `code`: render it, rather than printing its backticks.
  const toc = doc.sections.map((s) => `<a href="#${s.id}">${inline(s.title)}</a>`).join("\n        ");
  const body = doc.sections
    .map((s) => `<section class="doc-section" id="${s.id}"><h2>${inline(s.title)}</h2><div class="prose">${markdownToHtml(s.body, blocks)}</div></section>`)
    .join("\n");

  return DOCUMENT(
    `${doc.title} reference — ${content.reference.title}`,
    describe(content),
    `${header}

<main id="main">
  <div class="section">
    <div class="shell">
      ${head("reference", content.reference.title, content.reference.lede)}
      <div class="docs">
        <nav class="toc" aria-label="Contents">
        <p>Contents</p>
        ${toc}
        </nav>
        <div>
${body}
        </div>
      </div>
    </div>
  </div>
</main>

${footer}`,
    opts,
    REFERENCE,
  );
}


/** The example a composed section shows, as the README wrote it: for `llms.txt`, which is Markdown. */
function sectionBlock(section: Section, blocks: Block[]): Block | null {
  if (section.kind === "annotated" || section.kind === "measured" || section.kind === "graph") return resolve(section.block, blocks);
  if ((section.kind === "flow" || section.kind === "tiles") && section.panels?.length) return resolve(section.panels[0] as Ref, blocks);
  if (section.kind === "split" || section.kind === "start") return resolve(section.panels[0] as Ref, blocks);
  if (section.kind === "cards") return resolve(section.cards[0]!.block, blocks);
  if (section.kind === "steps") return resolve({ command: section.steps[0]!.command }, blocks);
  return null;
}

/** What a section shows besides its example, as Markdown lines: diagrams as lists, figures, notes. */
function sectionText(section: Section): string[] {
  const noteLines = (ns?: Note[]) => (ns ?? []).map((n) => `- **${n.title.replace(/\.$/, "")}**: ${n.body}`);
  switch (section.kind) {
    case "flow":
      return [
        ...section.stages.flatMap((s) => [`- **${s.title}**: ${s.items.join("; ")}`, ...(s.edge ? [`  - along the arrow: ${s.edge}`] : [])]),
        ...(section.loop ? [`- ${section.loop}`] : []),
        ...noteLines(section.notes),
      ];
    case "figures":
      return [...section.figures.map((f) => `- ${f.value} ${f.label} (without sgx: ${f.against})`), "", section.footnote];
    case "graph":
      return [`${section.center.name}, ${section.center.detail}:`, ...section.groups.map((g) => `- ${g.label}: ${g.items.join(", ")}`)];
    case "tiles":
      return [section.tiles.map((t) => t.name).join(", "), "", section.footnote, ...noteLines(section.notes)];
    case "split":
    case "shot":
    case "annotated":
    case "start":
      return noteLines(section.notes);
    case "cards":
      return section.cards.map((c) => `- **${c.title}**: ${c.body}`);
    case "questions":
      return section.questions.flatMap((q) => [`### ${q.title}`, "", q.body, ""]);
    default:
      return [];
  }
}

/**
 * The agent-readable siblings of the two pages. Same rule as the page: the prose is authored in the
 * content model, and every example is a block the README really captured.
 */
export function renderLlms(doc: Doc, opts: Options): string {
  const content = opts.page ?? PAGE;
  const blocks = parseBlocks([doc.intro, ...doc.sections.map((s) => s.body)].join("\n\n"));
  const out = [`# ${doc.title}`, "", content.hero.lede, ""];
  for (const section of content.sections) {
    const lede_ = "lede" in section ? section.lede : "";
    out.push(`## ${section.title}`, "", lede_, "");
    const text = sectionText(section);
    if (text.length) out.push(...text, "");
    const block = sectionBlock(section, blocks);
    if (block) out.push("```" + block.lang, block.text, "```", "");
  }
  out.push(
    "## Links",
    "",
    `- Reference (the full README): ${url(opts, REFERENCE)}`,
    `- Repository: ${opts.repo}`,
    `- Agent guide: ${url(opts, "AGENTS.md")}`,
    "",
  );
  return out.join("\n");
}

/** How an agent should use sgx: install, the smallest real run, the tools, and what to get right. */
export function renderAgents(doc: Doc, opts: Options): string {
  const content = opts.page ?? PAGE;
  const blocks = parseBlocks([doc.intro, ...doc.sections.map((s) => s.body)].join("\n\n"));
  const install = resolve({ contains: "bunx sgx.sh init --claude" }, blocks);
  const first = resolve({ command: "sgx brief src/auth/login.ts" }, blocks);
  return [
    `# ${doc.title} for agents`,
    "",
    content.hero.lede,
    "",
    "## Install",
    "",
    "```" + install.lang,
    install.text,
    "```",
    "",
    "## Before you change a file",
    "",
    "```" + first.lang,
    first.text,
    "```",
    "",
    "With the hooks wired you get the same notes when you read the file; `brief` adds owners, callers and tests.",
    "",
    "## Tools and commands",
    "",
    "- `find`: where the code that does X lives when you don't know its name: `path:line`, signature, the lines that matched, callers and notes.",
    "- `ask`: how does X work, where is X, why is X like this; answers from notes, code, history and sessions.",
    "- `brief`: notes, owners, callers and tests for the paths you are about to change.",
    "- `graph`: everything connected to a file, symbol, commit, person, note or session.",
    "- `review`: the current change's reach, the tests not run since the last edit, and the notes it touches.",
    "- `note`: record a decision, rule, gotcha or concept the next agent needs; it starts proposed.",
    "",
    "Claude Code gets `find` and `review` as MCP tools, plus `ask` and `note` once the repository keeps notes. The others are `sgx <command>` in the shell; `\"mcpTools\"` in `sgx.json` sets the list.",
    "",
    "## What to get right",
    "",
    "- Follow a rule or decision note for the file you are changing; if you think it no longer holds, say so instead of working around it.",
    "- Leave a question note to a person. Don't decide it in code.",
    "- Run `review` before you say you are done, and run the tests it lists as not run.",
    "",
    `Full reference: ${url(opts, REFERENCE)}`,
    "",
  ].join("\n");
}

/** The pages a crawler should know about, and permission to read all of them. */
/** The landing page as Markdown: what "copy page as Markdown" hands a reader or an agent. */
export const renderPageMarkdown = (doc: Doc, opts: Options): string => renderLlms(doc, opts);

/** The reference page as Markdown: the README itself, which is what that page renders. */
export const renderReferenceMarkdown = (readme: string): string => readme;

export function renderSitemap(opts: Options, paths: string[]): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
    ...paths.map((p) => `  <url><loc>${escape(url(opts, p))}</loc></url>`),
    `</urlset>`,
    "",
  ].join("\n");
}

export const renderRobots = (opts: Options): string => `User-agent: *\nAllow: /\nSitemap: ${url(opts, "sitemap.xml")}\n`;

if (import.meta.main) {
  const readme = readFileSync(join(project, "README.md"), "utf8");
  const doc = parseDoc(readme);
  const opts: Options = { version: pkg.version, repo: "https://github.com/TimMikeladze/sgx" };
  const dir = join(project, "site");
  mkdirSync(dir, { recursive: true });
  const pages = ["index.html", REFERENCE];
  const markdown = ["llms.txt", "AGENTS.md", "index.md", "reference.md"];
  for (const [name, text] of [
    ["index.html", renderPage(doc, opts)],
    [REFERENCE, renderReference(doc, opts)],
    ["llms.txt", renderLlms(doc, opts)],
    ["AGENTS.md", renderAgents(doc, opts)],
    ["index.md", renderPageMarkdown(doc, opts)],
    ["reference.md", renderReferenceMarkdown(readme)],
    ["sitemap.xml", renderSitemap(opts, [...pages, ...markdown])],
    ["robots.txt", renderRobots(opts)],
  ] as const) {
    writeFileSync(join(dir, name), text);
    console.log(`site/${name} · ${(text.length / 1024).toFixed(1)} KB`);
  }
  console.log(`${PAGE.sections.length} composed sections · ${doc.sections.length} README sections`);
}
