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
 * Output is one self-contained file: inline CSS, no JavaScript, no network fonts, no build step to
 * serve it. See `docs/landing-page.md`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { marked } from "marked";
import pkg from "../package.json" with { type: "json" };
import { project } from "./process.ts";
import { PAGE, type IconName, type Note, type Page, type Ref, type Section, type Social, type Stat } from "./site-content.ts";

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
  `<div class="${cls}">${items.map((n) => `<div class="note"><h3>${inline(n.title)}</h3><p>${inline(n.body)}</p></div>`).join("")}</div>`;

/** Section copy is markdown so it can carry `code` and emphasis; it is never block markdown. */
const inline = (text: string): string => marked.parseInline(text) as string;

const head = (eyebrow: string, icon: IconName, title: string, lede?: string): string =>
  `<p class="eyebrow">${glyph(icon)}<span>${escape(eyebrow)}</span></p><h2>${inline(title)}</h2>${lede ? `<p class="lede">${inline(lede)}</p>` : ""}`;

function renderSection(section: Section, blocks: Block[], index: number, opts: Options): string {
  const band = index % 2 === 1 ? " band" : "";
  const open = `<section class="section${band}" id="${section.id}"><div class="shell">`;
  const close = `</div></section>`;
  const panels = (refs: Ref[], caption?: string) =>
    `<div class="stack">${refs.map((r) => panel(resolve(r, blocks), "", r.label)).join("")}${caption ? `<p class="caption">${inline(caption)}</p>` : ""}</div>`;

  switch (section.kind) {
    case "steps":
      return `${open}${head(section.eyebrow, section.icon, section.title, section.lede)}
<ol class="steps">${section.steps
        .map((step, i) => {
          resolve({ command: step.command }, blocks);
          return `<li><span class="step-n">${String(i + 1).padStart(2, "0")}</span><h3>${inline(step.title)}</h3><p>${inline(step.body)}</p><p class="step-cmd"><span aria-hidden="true">$</span> <code>${escape(step.command)}</code></p></li>`;
        })
        .join("")}</ol>${close}`;

    case "split":
      return `${open}${head(section.eyebrow, section.icon, section.title, section.lede)}
<div class="split">${notes(section.notes)}${panels(section.panels, section.caption)}</div>${close}`;

    case "cards":
      return `${open}${head(section.eyebrow, section.icon, section.title, section.lede)}
<div class="cards">${section.cards
        .map((c) => `<div class="card">${panel(resolve(c.block, blocks))}<p class="eyebrow small">${glyph(c.icon, 14)}<span>${escape(c.eyebrow)}</span></p><h3>${inline(c.title)}</h3><p>${inline(c.body)}</p></div>`)
        .join("")}</div>${close}`;

    case "annotated":
      return `${open}${head(section.eyebrow, section.icon, section.title, section.lede)}
<div class="split wide-left">${panel(resolve(section.block, blocks))}<ol class="annots">${section.notes
        .map((n) => `<li><span class="annot-n">${section.notes.indexOf(n) + 1}</span><div><strong>${inline(n.title)}</strong> ${inline(n.body)}</div></li>`)
        .join("")}</ol></div>${close}`;

    case "tiles":
      return `${open}${head(section.eyebrow, section.icon, section.title, section.lede)}
<div class="tiles">${section.tiles
        .map(
          (t, i) =>
            `<div class="tile"><span class="tile-mark" data-hue="${i % 8}" aria-hidden="true">${escape(t.short)}</span><span class="tile-name">${escape(t.name)}</span><span class="badge ${t.badge.toLowerCase()}">${escape(t.badge)}</span></div>`,
        )
        .join("")}</div><p class="footnote">${inline(section.footnote)}</p>${close}`;

    case "measured": {
      const block = resolve(section.block, blocks);
      return `${open}${head(section.eyebrow, section.icon, section.title, section.lede)}
<div class="stats">${section.stats.map((s) => `<div class="stat"><span class="stat-v">${escape(figure(block, s))}</span><span class="stat-l">${escape(s.label)}</span></div>`).join("")}</div>
${panel(block, "", section.block.label)}<p class="footnote">${inline(section.footnote)}</p>${close}`;
    }

    case "columns":
      return `${open}${head(section.eyebrow, section.icon, section.title, section.lede)}
<div class="columns">${section.columns
        .map(
          (c) =>
            `<div class="column"><p class="col-head"><span>${escape(c.heading)}</span><span class="col-n">${c.items.length}</span></p><ul>${c.items.map((i) => `<li>${inline(i)}</li>`).join("")}</ul></div>`,
        )
        .join("")}</div><p class="more"><a href="${escape(link(section.link.href, opts))}">${inline(section.link.text)}</a></p>${close}`;

    case "questions":
      return `${open}${head(section.eyebrow, section.icon, section.title)}
<div class="qa">${section.questions
        .map((q) => `<details class="q"><summary><span>${inline(q.title)}</span><span class="q-mark" aria-hidden="true"></span></summary><p>${inline(q.body)}</p></details>`)
        .join("")}</div>${close}`;

    case "start":
      return `${open}${head(section.eyebrow, section.icon, section.title, section.lede)}
<div class="split">${notes(section.notes)}${panels(section.panels)}</div>${close}`;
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
  --paper: #ffffff;
  --band: #f6f7f8;
  --ink: #0b0d0f;
  --body: #52585e;
  --soft: #767d85;
  --line: #e4e7ea;
  --line-soft: #eef0f2;
  --blue: #2f6fed;
  --blue-deep: #1d4fbd;
  --blue-soft: #edf2fe;
  --green: #17914f;
  --green-soft: #e9f5ee;
  --amber: #a56a00;
  --red: #b4342a;
  --red-soft: #fdf1f0;
  --chip: #f1f2f4;
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  color-scheme: light;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 1rem/1.62 var(--sans); -webkit-font-smoothing: antialiased; }
a { color: var(--blue); text-underline-offset: .2em; text-decoration-thickness: 1px; }
a:hover { color: var(--blue-deep); }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; border-radius: 3px; }
code, pre, kbd { font-family: var(--mono); font-variant-ligatures: none; }
/* A long inline command must break rather than widen the page; a pre ignores this and scrolls. */
code { overflow-wrap: break-word; }
h1, h2, h3 { letter-spacing: -.028em; text-wrap: balance; }
.shell { width: min(1120px, calc(100% - 3rem)); margin-inline: auto; }
.skip { position: fixed; left: 1rem; top: -5rem; z-index: 100; background: var(--ink); color: #fff; padding: .7rem 1rem; border-radius: .4rem; text-decoration: none; }
.skip:focus { top: 1rem; }

/* header */
header.site { position: sticky; top: 0; z-index: 30; background: rgba(255,255,255,.88); backdrop-filter: blur(10px); border-bottom: 1px solid var(--line); }
.nav { display: flex; align-items: center; gap: .9rem; min-height: 3.5rem; }
.brand { display: inline-flex; align-items: center; gap: .5rem; text-decoration: none; color: var(--ink); font: 600 1.06rem/1 var(--sans); }
.brand .mark { display: grid; place-items: center; width: 1.6rem; height: 1.6rem; border-radius: .4rem; background: var(--ink); color: #fff; font: 600 .9rem/1 var(--sans); }
.pill { border-radius: 99px; background: var(--blue-soft); color: var(--blue); font: 600 .68rem/1 var(--mono); letter-spacing: .04em; padding: .3rem .45rem; }
.nav-links { display: flex; align-items: center; gap: .15rem; margin-inline: auto; font-size: .88rem; }
.nav-links a { padding: .34rem .55rem; border-radius: .4rem; color: var(--body); text-decoration: none; }
.nav-links a:hover { color: var(--ink); background: var(--line-soft); }
.nav-end { display: flex; align-items: center; gap: .45rem; font-size: .88rem; }
.nav-end a:not(.button) { padding: .34rem .5rem; border-radius: .4rem; color: var(--body); text-decoration: none; }
.nav-end a:not(.button):hover { color: var(--ink); background: var(--line-soft); }

.button {
  display: inline-flex; align-items: center; justify-content: center; gap: .45rem;
  padding: .58rem 1rem; border-radius: .5rem; border: 1px solid #000;
  background: linear-gradient(180deg, #23282d 0%, var(--ink) 58%, #05070a 100%);
  color: #fff; font: 550 .92rem/1.15 var(--sans); letter-spacing: -.005em; text-decoration: none; white-space: nowrap;
  box-shadow: inset 0 1px 0 rgba(255,255,255,.16), 0 1px 1px rgba(11,13,15,.16), 0 4px 12px -4px rgba(11,13,15,.45);
  transition: transform .14s ease, box-shadow .14s ease, background .14s ease, border-color .14s ease;
}
.button:hover { color: #fff; transform: translateY(-1px); box-shadow: inset 0 1px 0 rgba(255,255,255,.2), 0 2px 3px rgba(11,13,15,.18), 0 10px 22px -8px rgba(11,13,15,.5); }
.button:active { transform: translateY(0); box-shadow: inset 0 1px 2px rgba(0,0,0,.45); }
.button .glyph { opacity: .78; }
.button.small { padding: .44rem .78rem; font-size: .86rem; border-radius: .45rem; }
.button.ghost {
  background: var(--paper); border-color: var(--line); color: var(--ink);
  box-shadow: 0 1px 1px rgba(11,13,15,.04), 0 4px 10px -6px rgba(11,13,15,.2);
}
.button.ghost:hover { color: var(--ink); border-color: #cfd5db; background: #fcfdfd; box-shadow: 0 2px 3px rgba(11,13,15,.06), 0 10px 20px -10px rgba(11,13,15,.28); }
.button.ghost .glyph { opacity: .55; }

/* sections */
.section { padding-block: clamp(2.9rem, 5.2vw, 4.6rem); scroll-margin-top: 4rem; }
.section.band { background: var(--band); border-block: 1px solid var(--line); }
.section + .section:not(.band) { border-top: 1px solid var(--line); }
.eyebrow { display: inline-flex; align-items: center; gap: .42rem; margin: 0 0 .72rem; color: var(--blue); font: 600 .71rem/1.2 var(--mono); letter-spacing: .1em; text-transform: uppercase; }
.eyebrow.small { margin: 1.1rem 0 .42rem; gap: .36rem; }
.glyph { flex: none; opacity: .92; }
.section h2 { margin: 0; font: 700 clamp(1.7rem, 3.2vw, 2.25rem)/1.12 var(--sans); max-width: 24ch; }
.lede { margin: .85rem 0 0; max-width: 70ch; color: var(--body); font-size: 1rem; text-wrap: pretty; }
.caption { margin: .75rem 0 0; color: var(--soft); font: .78rem/1.5 var(--mono); text-wrap: pretty; }
.footnote { margin: 1.3rem 0 0; max-width: 78ch; color: var(--soft); font-size: .88rem; text-wrap: pretty; }
.more { margin: 1.9rem 0 0; }

/* hero */
.hero { padding-block: clamp(2.6rem, 4.4vw, 4rem) clamp(3rem, 5.4vw, 4.8rem); }
.hero-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.08fr); gap: clamp(2rem, 5vw, 4rem); align-items: center; }
.hero h1 { margin: 0; font: 700 clamp(2.2rem, 4.5vw, 3.1rem)/1.07 var(--sans); letter-spacing: -.035em; max-width: 15ch; }
.hero .lede { margin-top: 1.1rem; font-size: 1.06rem; }
.cta { display: flex; flex-wrap: wrap; gap: .55rem; margin-top: 1.6rem; }
/* The hero panel scrolls rather than setting the height of the whole first screen. */
.hero .p-body { max-height: 30rem; overflow: auto; }
.hero-note { margin: 1.15rem 0 0; max-width: 56ch; color: var(--soft); font-size: .87rem; text-wrap: pretty; }

/* code panel */
.panel { margin: 0; border: 1px solid var(--line); border-radius: .6rem; background: var(--paper); overflow: hidden; }
.p-bar { display: flex; align-items: center; gap: .45rem; padding: .58rem .85rem; background: #fbfbfc; border-bottom: 1px solid var(--line-soft); font: .8rem/1.4 var(--mono); color: var(--ink); }
.p-bar code { overflow-wrap: anywhere; }
.p-dollar { color: var(--soft); }
.p-tag { margin-left: auto; flex: none; padding: .18rem .42rem; border-radius: .3rem; background: var(--chip); color: var(--soft); font-size: .72rem; letter-spacing: .02em; }
.p-body { margin: 0; padding: .85rem .95rem 1rem; overflow-x: auto; font-size: .775rem; line-height: 1.62; color: #2c3238; }
.t-prompt { color: var(--soft); }
.t-pass { color: var(--green); font-weight: 600; }
.t-fail { color: var(--red); font-weight: 600; }
.t-warn { color: var(--amber); font-weight: 600; }
.t-note { color: var(--blue); font-weight: 600; }
.t-handle { color: var(--blue); }
.checks { border-top: 1px solid var(--line-soft); background: #fcfdfd; }
.checks div { display: flex; gap: .6rem; align-items: baseline; padding: .55rem .95rem; border-bottom: 1px solid var(--line-soft); font-size: .84rem; }
.checks div:last-child { border-bottom: 0; }
.checks .tick { color: var(--green); font-weight: 700; }
.checks .val { margin-left: auto; flex: none; color: var(--soft); font: .76rem/1.4 var(--mono); }

/* steps */
.steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 2rem; margin: 2.8rem 0 0; padding: 0; list-style: none; counter-reset: none; }
.steps li { display: flex; flex-direction: column; min-width: 0; border-top: 2px solid var(--ink); padding-top: 1rem; }
.step-n { display: block; margin-bottom: .7rem; color: var(--blue); font: 600 .72rem/1 var(--mono); letter-spacing: .1em; }
.steps h3 { margin: 0 0 .5rem; font: 600 1.06rem/1.35 var(--sans); }
.steps p { margin: 0; color: var(--body); font-size: .93rem; text-wrap: pretty; }
.step-cmd { margin-top: auto !important; padding: .5rem .65rem; border: 1px solid var(--line); border-radius: .4rem; background: var(--paper); font: .78rem/1.4 var(--mono); color: var(--ink) !important; overflow-x: auto; }
.step-cmd span { color: var(--soft); }

/* split */
.split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr); gap: clamp(2rem, 4vw, 3.5rem); margin-top: 2.8rem; align-items: start; }
.split.wide-left { grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); align-items: start; }
.notes { display: grid; gap: 1.6rem; }
.note h3 { margin: 0 0 .35rem; font: 600 1.02rem/1.35 var(--sans); }
.note p { margin: 0; color: var(--body); font-size: .94rem; text-wrap: pretty; }
.stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; align-content: start; position: sticky; top: 5.5rem; }

/* cards */
/* subgrid keeps the eyebrow, title and prose on one line across the three cards, whatever the
   panel above them costs. */
.cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); grid-template-rows: auto auto auto auto; column-gap: 2rem; row-gap: 0; margin-top: 2.8rem; }
.card { display: grid; grid-row: span 4; grid-template-columns: minmax(0, 1fr); grid-template-rows: subgrid; align-content: start; gap: 0; }
.card h3 { margin: 0 0 .45rem; font: 600 1.04rem/1.35 var(--sans); }
.card p:last-child { margin: 0; color: var(--body); font-size: .92rem; text-wrap: pretty; }
.card .p-body { white-space: pre-wrap; overflow-wrap: anywhere; font-size: .74rem; }

/* annotated */
.annots { margin: 0; padding: 0; list-style: none; display: grid; gap: 1.4rem; align-content: start; }
.annots li { display: flex; gap: .85rem; color: var(--body); font-size: .94rem; text-wrap: pretty; }
.annots strong { color: var(--ink); font-weight: 600; }
.annot-n { flex: none; display: grid; place-items: center; width: 1.45rem; height: 1.45rem; border-radius: 99px; background: var(--blue); color: #fff; font: 600 .74rem/1 var(--mono); }

/* tiles */
.tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(13.5rem, 1fr)); gap: .75rem; margin-top: 2.8rem; }
.tile { display: flex; align-items: center; gap: .6rem; padding: .7rem .8rem; border: 1px solid var(--line); border-radius: .55rem; background: var(--paper); }
.tile-mark { flex: none; display: grid; place-items: center; width: 1.75rem; height: 1.75rem; border-radius: .4rem; color: #fff; font: 600 .63rem/1 var(--mono); }
.tile-mark[data-hue="0"] { background: #2f6fed; } .tile-mark[data-hue="1"] { background: #7b5cf0; }
.tile-mark[data-hue="2"] { background: #17914f; } .tile-mark[data-hue="3"] { background: #c2601c; }
.tile-mark[data-hue="4"] { background: #b4342a; } .tile-mark[data-hue="5"] { background: #0e7d84; }
.tile-mark[data-hue="6"] { background: #8a4fa8; } .tile-mark[data-hue="7"] { background: #4a5560; }
.tile-name { font-size: .92rem; font-weight: 500; }
.badge { margin-left: auto; flex: none; padding: .2rem .42rem; border-radius: .3rem; font: 600 .65rem/1 var(--mono); letter-spacing: .06em; text-transform: uppercase; }
.badge.deep { background: var(--green-soft); color: var(--green); }
.badge.outline { background: var(--chip); color: var(--soft); }

/* stats */
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: .65rem; margin: 2.1rem 0 .9rem; }
.stat { padding: .95rem 1rem; border: 1px solid var(--line); border-radius: .55rem; background: var(--paper); }
.stat-v { display: block; font: 600 1.5rem/1.15 var(--sans); letter-spacing: -.03em; }
.stat-l { display: block; margin-top: .3rem; color: var(--soft); font-size: .83rem; }

/* columns */
.columns { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: clamp(1.5rem, 3vw, 3rem); margin-top: 2.8rem; }
.col-head { display: flex; align-items: baseline; margin: 0 0 .2rem; padding-bottom: .55rem; border-bottom: 1.5px solid var(--ink); font: 600 .72rem/1.2 var(--mono); letter-spacing: .11em; text-transform: uppercase; }
.col-n { margin-left: auto; color: var(--soft); }
.columns ul { margin: 0; padding: 0; list-style: none; }
.columns li { padding: .7rem 0; border-bottom: 1px solid var(--line); color: var(--ink); font-size: .93rem; }
.columns li:last-child { border-bottom: 0; }
.columns code { font-size: .86em; }

/* questions */
.qa { margin-top: 2.6rem; border-top: 1px solid var(--line); }
.q { border-bottom: 1px solid var(--line); }
.q > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 1rem; padding: 1.05rem 0; font: 500 1.02rem/1.4 var(--sans); }
.q > summary::-webkit-details-marker { display: none; }
.q-mark { margin-left: auto; flex: none; position: relative; width: .8rem; height: .8rem; }
.q-mark::before, .q-mark::after { content: ""; position: absolute; inset: 50% 0 auto; height: 1.5px; background: var(--soft); }
.q-mark::after { transform: rotate(90deg); }
.q[open] .q-mark::after { display: none; }
.q > p { margin: -.2rem 0 1.2rem; max-width: 74ch; color: var(--body); font-size: .95rem; text-wrap: pretty; }

/* reference page */
.docs { display: grid; grid-template-columns: 14rem minmax(0, 1fr); gap: clamp(2rem, 4vw, 4rem); margin-top: 3rem; align-items: start; }
.toc { position: sticky; top: 5.5rem; padding-right: 1rem; border-right: 1px solid var(--line); }
.toc p { margin: 0 0 .6rem; color: var(--soft); font: 600 .72rem/1.2 var(--mono); letter-spacing: .11em; text-transform: uppercase; }
.toc a { display: block; padding: .28rem 0; color: var(--body); font-size: .88rem; text-decoration: none; text-wrap: pretty; }
.toc a:hover { color: var(--ink); }
.doc-section { padding-block: 2.8rem; border-top: 1px solid var(--line); scroll-margin-top: 5.5rem; }
.doc-section:first-child { padding-top: 0; border-top: 0; }
.doc-section > h2 { margin: 0 0 1.3rem; font: 700 clamp(1.4rem, 2.6vw, 1.75rem)/1.2 var(--sans); }
.prose { max-width: 80ch; }
.prose p, .prose li { color: var(--body); text-wrap: pretty; }
.prose p { margin: 0 0 1rem; }
.prose strong { color: var(--ink); }
.prose h3.sub { margin: 2.2rem 0 .8rem; font: 600 1.02rem/1.35 var(--sans); }
.prose h4.sub { margin: 1.6rem 0 .6rem; font: 600 .95rem/1.35 var(--sans); }
.prose .panel { margin: 1.2rem 0; }
.prose code { background: var(--chip); padding: .12em .35em; border-radius: .25rem; font-size: .86em; }
.prose pre code, .prose .p-bar code { background: none; padding: 0; }
.prose blockquote { margin: 1.2rem 0; padding-left: 1rem; border-left: 2px solid var(--line); }
.table-wrap { margin: 1.3rem 0; overflow-x: auto; border: 1px solid var(--line); border-radius: .55rem; background: var(--paper); }
table { border-collapse: collapse; width: 100%; min-width: 34rem; font-size: .88rem; }
th, td { padding: .6rem .8rem; border-bottom: 1px solid var(--line-soft); text-align: left; vertical-align: top; }
th { font: 600 .68rem/1.3 var(--mono); letter-spacing: .07em; text-transform: uppercase; }
td { color: var(--body); }
tr:last-child td { border-bottom: 0; }

footer.site { border-top: 1px solid var(--line); padding-block: 2.4rem 3.2rem; color: var(--soft); font-size: .87rem; }
footer.site .row { display: flex; flex-wrap: wrap; align-items: baseline; gap: .8rem 1.5rem; }
footer.site .built { margin-left: auto; font: .77rem/1.5 var(--mono); }
.icon-links { display: flex; align-items: center; gap: .1rem; }
.icon-links a { display: inline-flex; padding: .38rem; border-radius: .4rem; color: var(--soft); text-decoration: none; }
.icon-links a:hover { color: var(--ink); background: var(--line-soft); }
.nav-end .icon-links { margin-right: .2rem; }
footer.site .icon-links { margin-left: .2rem; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

@media (max-width: 1000px) {
  .hero-grid, .split, .split.wide-left { grid-template-columns: minmax(0, 1fr); }
  .stack { position: static; }
  .steps, .cards, .columns { grid-template-columns: minmax(0, 1fr); gap: 1.8rem; }
  .cards { grid-template-rows: none; row-gap: 1.8rem; }
  .card { grid-row: auto; grid-template-rows: none; }
  .hero h1, .section h2 { max-width: none; }
  .docs { grid-template-columns: minmax(0, 1fr); gap: 2rem; }
  .toc { position: static; padding: 0 0 1.4rem; border-right: 0; border-bottom: 1px solid var(--line); columns: 2; }
  .nav-links { display: none; }
}
@media (max-width: 620px) {
  .shell { width: calc(100% - 2rem); }
  .nav-end .hide-sm { display: none; }
  .toc { columns: 1; }
  .p-body { font-size: .72rem; }
}
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } .button { transition: none; } .button:hover, .button:active { transform: none; } }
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
/** A page's absolute URL under the origin the content model names. */
export const url = (opts: Options, path: string): string => `${(opts.page ?? PAGE).origin.replace(/\/$/, "")}/${path}`;

const link = (href: string, opts: Options): string =>
  href === "repo" ? opts.repo : href.startsWith("reference") ? REFERENCE + href.slice("reference".length) : href;

/**
 * Head metadata and the JSON-LD, written once from the content model. `canonical` is the page's own
 * URL under `PAGE.origin`, so the built site and the agent-readable files agree about where it lives.
 */
const DOCUMENT = (title: string, description: string, body: string, opts: Options, path: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<meta name="description" content="${escape(description.slice(0, 180))}">
<meta property="og:title" content="${escape(title)}">
<meta property="og:description" content="${escape(description.slice(0, 180))}">
<meta property="og:type" content="website">
<meta property="og:url" content="${escape(url(opts, path))}">
<meta name="twitter:card" content="summary">
<link rel="canonical" href="${escape(url(opts, path))}">
<meta name="theme-color" content="#ffffff">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%230b0d0f'/%3E%3Cg fill='none' stroke='%23fff' stroke-width='2'%3E%3Ccircle cx='10' cy='10' r='3'/%3E%3Ccircle cx='22' cy='16' r='3'/%3E%3Ccircle cx='10' cy='23' r='3'/%3E%3Cpath d='M13 11.6 19 14.4M13 21.4 19 18.6'/%3E%3C/g%3E%3C/svg%3E">
<style>${CSS}</style>
<script type="application/ld+json">${JSON.stringify({
  "@context": "https://schema.org",
  "@type": "SoftwareSourceCode",
  name: "sgx",
  description: description.slice(0, 180),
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
  activity: `<path d="M2.8 12.4h4l2.6-6.8 4.2 12.8 2.6-6h4.8"/>`,
  trend: `<path d="M3.2 16.8 9 10.6l3.6 3.4 7.6-7.8"/><path d="M15.6 6.2h4.8v4.8"/>`,
  "pull-request": `<circle cx="6.4" cy="5.6" r="2.6"/><circle cx="6.4" cy="18.4" r="2.6"/><circle cx="17.6" cy="18.4" r="2.6"/><path d="M6.4 8.2v7.6M17.6 15.8V9.6l-3.4-3.4h-2.8"/><path d="m13.4 3.8-2 2.4 2 2.4"/>`,
};

/** A stroked glyph at the size its context wants. Decorative: the text beside it carries the name. */
const glyph = (name: IconName, size = 15): string =>
  `<svg class="glyph" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${GLYPHS[name]}</svg>`;

/** Icon links for the header and the footer: the label is the accessible name, never visible text. */
const iconLinks = (items: Social[], opts: Options, cls: string): string =>
  `<span class="${cls}">${items
    .map(
      (i) =>
        `<a href="${escape(link(i.href, opts))}" title="${escape(i.label)}"><span class="sr-only">${escape(i.label)}</span>` +
        `<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true" focusable="false">${BRAND[i.icon as Exclude<Social["icon"], "text">]}</svg></a>`,
    )
    .join("")}</span>`;

function chrome(doc: Doc, opts: Options, links: { text: string; href: string }[], home: string) {
  const all = (opts.page ?? PAGE).social;
  const headerIcons = iconLinks(
    all.filter((s) => s.where.includes("header") && s.icon !== "text"),
    opts,
    "icon-links",
  );
  const footerIcons = iconLinks(
    all.filter((s) => s.where.includes("footer") && s.icon !== "text"),
    opts,
    "icon-links",
  );
  // A domain is not a brand mark, so it reads as a link rather than a glyph.
  const footerText = all
    .filter((s) => s.where.includes("footer") && s.icon === "text")
    .map((s) => `<a href="${escape(link(s.href, opts))}">${escape(s.label)}</a>`)
    .join("");
  return {
    header: `<header class="site">
  <div class="shell nav">
    <a class="brand" href="${escape(home)}"><span class="mark" aria-hidden="true">◗</span><span>${escape(doc.title)}</span><span class="pill">v${escape(opts.version)}</span></a>
    <nav class="nav-links" aria-label="Sections">
      ${links.map((l) => `<a href="${escape(link(l.href, opts))}">${escape(l.text)}</a>`).join("\n      ")}
    </nav>
    <div class="nav-end">
      <a class="hide-sm" href="${escape(REFERENCE)}">Reference</a>
      ${headerIcons}
      <a class="button small" href="${escape(home)}#start">${glyph("terminal", 14)}<span>Install</span></a>
    </div>
  </div>
</header>`,
    footer: `<footer class="site">
  <div class="shell row">
    <span>${escape(doc.title)} v${escape(opts.version)}</span>
    <a href="${escape(REFERENCE)}">Reference</a>
    ${footerText}
    <span class="built">Generated from README.md · every command shown was run</span>
    ${footerIcons}
  </div>
</footer>`,
  };
}

/** The first paragraph of the README: the hero's lede, and both pages' meta description. */
const lede = (doc: Doc): string => (doc.intro.split(/\n\s*\n/)[0] ?? "").replace(/\n/g, " ").trim();

export function renderPage(doc: Doc, opts: Options): string {
  const content = opts.page ?? PAGE;
  const blocks = parseBlocks([doc.intro, ...doc.sections.map((s) => s.body)].join("\n\n"));
  const hero = content.hero;

  const checks = `<div class="checks">${hero.checks
    .map((c) => `<div><span class="tick" aria-hidden="true">✓</span><span>${inline(c.label)}</span><span class="val">${escape(c.value)}</span></div>`)
    .join("")}</div>`;

  const links = content.sections.filter((s) => s.kind !== "start").slice(0, 5).map((s) => ({ text: s.eyebrow, href: `#${s.id}` }));
  const { header, footer } = chrome(doc, opts, links, "index.html");

  return DOCUMENT(
    `${doc.title} — ${hero.headline.replace(/\.$/, "")}`,
    lede(doc),
    `${header}

<main id="main">
  <div class="section hero">
    <div class="shell hero-grid">
      <div>
        <p class="eyebrow">${escape(content.tagline)}</p>
        <h1>${inline(hero.headline)}</h1>
        <p class="lede">${inline(lede(doc))}</p>
        <div class="cta">
          <a class="button" href="${escape(link(hero.primary.href, opts))}">${glyph(hero.primary.icon, 15)}<span>${escape(hero.primary.text)}</span></a>
          <a class="button ghost" href="${escape(link(hero.secondary.href, opts))}">${glyph(hero.secondary.icon, 15)}<span>${escape(hero.secondary.text)}</span></a>
        </div>
        <p class="hero-note">${inline(hero.note)}</p>
      </div>
      <div class="stack">
        ${panel(resolve(hero.block, blocks), checks)}
        <p class="caption">${inline(hero.caption)}</p>
      </div>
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
  const { header, footer } = chrome(doc, opts, [{ text: "Overview", href: "index.html" }], "index.html");

  const toc = doc.sections.map((s) => `<a href="#${s.id}">${escape(s.title)}</a>`).join("\n        ");
  const body = doc.sections
    .map((s) => `<section class="doc-section" id="${s.id}"><h2>${escape(s.title)}</h2><div class="prose">${markdownToHtml(s.body, blocks)}</div></section>`)
    .join("\n");

  return DOCUMENT(
    `${doc.title} reference — ${content.reference.title.replace(/\.$/, "")}`,
    lede(doc),
    `${header}

<main id="main">
  <div class="section">
    <div class="shell">
      ${head(content.reference.eyebrow, content.reference.icon, content.reference.title, content.reference.lede)}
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
  if (section.kind === "annotated" || section.kind === "measured") return resolve(section.block, blocks);
  if (section.kind === "split" || section.kind === "start") return resolve(section.panels[0] as Ref, blocks);
  if (section.kind === "cards") return resolve(section.cards[0]!.block, blocks);
  if (section.kind === "steps") return resolve({ command: section.steps[0]!.command }, blocks);
  return null;
}

/**
 * The agent-readable siblings of the two pages. Same rule as the page: the prose is authored in the
 * content model, and every example is a block the README really captured.
 */
export function renderLlms(doc: Doc, opts: Options): string {
  const content = opts.page ?? PAGE;
  const blocks = parseBlocks([doc.intro, ...doc.sections.map((s) => s.body)].join("\n\n"));
  const out = [`# ${doc.title}`, "", lede(doc), ""];
  for (const section of content.sections) {
    const lede_ = "lede" in section ? section.lede : "";
    out.push(`## ${section.title.replace(/\.$/, "")}`, "", lede_, "");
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

/** How an agent should use sgx: install, the smallest real run, the tools, and the three mistakes. */
export function renderAgents(doc: Doc, opts: Options): string {
  const blocks = parseBlocks([doc.intro, ...doc.sections.map((s) => s.body)].join("\n\n"));
  const install = resolve({ contains: "bun link" }, blocks);
  const first = resolve({ command: "sgx find login --limit 3" }, blocks);
  const tools = doc.sections.find((s) => s.id === slug("MCP: agent tools and schema cost"));
  const table = (tools?.body.match(/^\|[\s\S]*?\n\n/m) ?? [""])[0].trim();
  return [
    `# ${doc.title} for agents`,
    "",
    lede(doc),
    "",
    "## Install",
    "",
    "```" + install.lang,
    install.text,
    "```",
    "",
    "`sgx init --claude` merges the MCP server and both hooks into the repository's own config.",
    "",
    "## The smallest useful run",
    "",
    "```" + first.lang,
    first.text,
    "```",
    "",
    "Handles like `@twtp1` are stable ids: pass one back to `show` instead of searching again.",
    "",
    "## Tools",
    "",
    table,
    "",
    "## Three mistakes that waste the context window",
    "",
    "1. Grepping the repository instead of `where` / `find`, and reading a whole file instead of `outline` / `show`. `sgx improve` measures exactly this and rewrites the session instructions.",
    "2. Treating an edge as type-checked. Resolution is syntactic, every edge carries a confidence, and inferred ones print `~`.",
    "3. Asking `where` before `sgx enrich`. Without the semantic layer it reports a finding, not an answer.",
    "",
    `Full reference: ${url(opts, REFERENCE)}`,
    "",
  ].join("\n");
}

/** The pages a crawler should know about, and permission to read all of them. */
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
  for (const [name, text] of [
    ["index.html", renderPage(doc, opts)],
    [REFERENCE, renderReference(doc, opts)],
    ["llms.txt", renderLlms(doc, opts)],
    ["AGENTS.md", renderAgents(doc, opts)],
    ["sitemap.xml", renderSitemap(opts, [...pages, "llms.txt", "AGENTS.md"])],
    ["robots.txt", renderRobots(opts)],
  ] as const) {
    writeFileSync(join(dir, name), text);
    console.log(`site/${name} · ${(text.length / 1024).toFixed(1)} KB`);
  }
  console.log(`${PAGE.sections.length} composed sections · ${doc.sections.length} README sections`);
}
