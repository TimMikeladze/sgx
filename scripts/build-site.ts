/**
 * Build `site/index.html` from the repository's own markdown.
 *
 *   bun run site
 *
 * The page carries no prose of its own. Every word and every code block comes from `README.md`, so
 * the landing page cannot drift from the documentation, and every command shown on it is one that
 * was really run — the README's blocks are captured output, not illustrations.
 *
 * Output is one self-contained file: inline CSS, no JavaScript, no network fonts, no build step to
 * serve it. Open it, or put it behind any static host.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { marked } from "marked";
import pkg from "../package.json" with { type: "json" };
import { project } from "./process.ts";

export interface Section {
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
  sections: Section[];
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
  const sections: Section[] = [];
  let current: Section | null = null;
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

const escape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Terminal blocks get a frame with the command on its bar, because a reader should be able to see
 * what produced the output without reading it. Everything else renders as an ordinary code block.
 */
function renderCode(code: string, language: string): string {
  const lines = code.split("\n");
  const command = lines[0]?.startsWith("$ ") ? lines[0].slice(2) : null;
  const body = command === null ? code : lines.slice(1).join("\n").replace(/^\n+/, "");
  if (command === null) {
    return `<pre class="block"><code>${escape(code)}</code></pre>`;
  }
  return [
    `<figure class="frame">`,
    `<figcaption class="frame-bar"><span class="dollar" aria-hidden="true">$</span><code>${escape(command)}</code></figcaption>`,
    `<pre class="frame-body"><code>${escape(body)}</code></pre>`,
    `</figure>`,
  ].join("");
}

/** The first sentence of the intro: the hero's lede. */
function lede(intro: string): string {
  const first = intro.split(/\n\s*\n/)[0] ?? "";
  return first.replace(/\n/g, " ").trim();
}

/** The paragraphs after the lede, which say what is actually new. */
const restOfIntro = (intro: string): string[] => intro.split(/\n\s*\n/).slice(1).map((p) => p.replace(/\n/g, " ").trim()).filter(Boolean);

function markdownToHtml(md: string): string {
  const renderer = new marked.Renderer();
  renderer.code = ({ text, lang }) => renderCode(text, lang ?? "");
  renderer.table = (token) => {
    const head = token.header.map((c) => `<th>${marked.parseInline(c.text) as string}</th>`).join("");
    const rows = token.rows
      .map((row) => `<tr>${row.map((c) => `<td>${marked.parseInline(c.text) as string}</td>`).join("")}</tr>`)
      .join("");
    return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
  };
  renderer.heading = ({ text, depth }) => {
    const inner = marked.parseInline(text) as string;
    return `<h${depth + 1} class="sub" id="${slug(text)}">${inner}</h${depth + 1}>`;
  };
  return marked.parse(md, { renderer, async: false }) as string;
}

/** Sections whose content is reference material rather than an argument, collapsed by default. */
const FOLDED = new Set(["cli-reference", "language-support", "end-to-end-checks-and-benchmark", "boundaries-and-spec-reconciliation"]);

const CSS = `
:root {
  --paper: #f4f1ea;
  --panel: #fffefb;
  --ink: #16181a;
  --muted: #5b6066;
  --rule: #cec9bf;
  --rule-soft: #e2ded5;
  --signal: #1f6f5c;
  --signal-deep: #14503f;
  --accent: #b2492a;
  --term: #14171a;
  --term-ink: #e7e5df;
  --term-dim: #8b9198;
  --display: Georgia, "Times New Roman", serif;
  --sans: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
  color-scheme: light;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  color: var(--ink);
  font: 1rem/1.65 var(--sans);
  background:
    linear-gradient(rgba(22,24,26,.032) 1px, transparent 1px),
    linear-gradient(90deg, rgba(22,24,26,.032) 1px, transparent 1px),
    var(--paper);
  background-size: 30px 30px;
}
body::before {
  content: ""; position: fixed; inset: 0; pointer-events: none; z-index: -1;
  background: linear-gradient(90deg, rgba(244,241,234,.97), rgba(244,241,234,.66) 16%, rgba(244,241,234,.66) 84%, rgba(244,241,234,.97));
}
a { color: inherit; text-decoration-color: var(--rule); text-underline-offset: .18em; }
a:hover { color: var(--signal-deep); }
a:focus-visible, summary:focus-visible { outline: 3px solid var(--signal); outline-offset: 3px; border-radius: 3px; }
code, pre, kbd { font-family: var(--mono); }
.shell { width: min(1120px, calc(100% - 3rem)); margin-inline: auto; }
.skip { position: fixed; left: 1rem; top: -5rem; z-index: 100; background: var(--ink); color: var(--panel); padding: .7rem 1rem; border-radius: .35rem; }
.skip:focus { top: 1rem; }

header.site {
  position: sticky; top: 0; z-index: 20;
  backdrop-filter: blur(8px);
  background: color-mix(in srgb, var(--paper) 88%, transparent);
  border-bottom: 1px solid var(--rule-soft);
}
.nav-row { display: flex; align-items: center; gap: 1.2rem; min-height: 4rem; flex-wrap: wrap; }
.brand { display: inline-flex; align-items: baseline; gap: .55rem; font: 600 1.05rem/1 var(--sans); letter-spacing: -.01em; text-decoration: none; }
.brand .mark { font: 500 1.35rem/1 var(--display); color: var(--signal); }
.brand .ver { font: 500 .7rem/1 var(--mono); color: var(--muted); letter-spacing: .06em; }
.nav-links { margin-left: auto; display: flex; align-items: center; gap: 1.1rem; flex-wrap: wrap; font-size: .9rem; }
.nav-links a { color: var(--muted); text-decoration: none; }
.nav-links a:hover { color: var(--ink); }

.eyebrow { margin: 0 0 .8rem; color: var(--signal-deep); font: 700 .7rem/1.2 var(--mono); letter-spacing: .12em; text-transform: uppercase; }
.hero { padding-block: clamp(3.5rem, 8vw, 6.5rem); }
.hero h1 { margin: 0 0 1.4rem; font: 500 clamp(2.9rem, 7.5vw, 6rem)/.93 var(--display); letter-spacing: -.055em; text-wrap: balance; max-width: 15ch; }
.lede { margin: 0 0 1.6rem; max-width: 62ch; font-size: clamp(1.1rem, 2vw, 1.35rem); line-height: 1.5; color: var(--ink); text-wrap: pretty; }
.hero-rest { display: grid; gap: 1rem; max-width: 70ch; margin: 0 0 2.2rem; color: var(--muted); }
.hero-rest p { margin: 0; text-wrap: pretty; }
.cta { display: flex; flex-wrap: wrap; gap: .7rem; align-items: center; }
.button { display: inline-flex; align-items: center; gap: .5rem; padding: .62rem 1.1rem; border-radius: .4rem; border: 1px solid var(--rule); background: var(--panel); font: 500 .92rem/1 var(--sans); text-decoration: none; }
.button.primary { background: var(--signal); border-color: var(--signal); color: #fff; }
.button.primary:hover { background: var(--signal-deep); color: #fff; }
.button:hover { border-color: var(--ink); }

.section { padding-block: clamp(3.2rem, 7vw, 5.5rem); border-top: 1px solid var(--rule-soft); scroll-margin-top: 5rem; }
.section > h2 { margin: 0 0 1.6rem; font: 500 clamp(1.8rem, 3.6vw, 2.9rem)/1.06 var(--display); letter-spacing: -.035em; text-wrap: balance; }
.section h3.sub { margin: 2.4rem 0 .9rem; font: 600 1.06rem/1.3 var(--sans); letter-spacing: -.005em; }
.section h4.sub { margin: 1.8rem 0 .7rem; font: 600 .95rem/1.3 var(--sans); }
.prose { max-width: 74ch; }
.prose p { margin: 0 0 1.05rem; color: var(--muted); text-wrap: pretty; }
.prose li { margin: 0 0 .45rem; color: var(--muted); }
.prose strong { color: var(--ink); }
.prose > :last-child { margin-bottom: 0; }
.prose code { background: color-mix(in srgb, var(--ink) 6%, transparent); padding: .1em .34em; border-radius: .25rem; font-size: .88em; }

figure.frame { margin: 1.4rem 0; max-width: 100%; border: 1px solid var(--rule); border-radius: .5rem; overflow: hidden; background: var(--term); box-shadow: 0 18px 48px -40px rgba(22,24,26,.85); }
.frame-bar { display: flex; align-items: center; gap: .55rem; padding: .55rem .85rem; background: #1d2126; border-bottom: 1px solid #2b3037; color: var(--term-dim); font: .8rem/1.4 var(--mono); }
.frame-bar .dollar { color: var(--signal); font-weight: 700; }
.frame-bar code { color: var(--term-ink); background: none; padding: 0; overflow-wrap: anywhere; }
.frame-body { margin: 0; padding: .9rem 1rem 1.05rem; overflow-x: auto; color: var(--term-ink); font-size: .82rem; line-height: 1.55; }
pre.block { margin: 1.3rem 0; padding: .95rem 1.05rem; overflow-x: auto; background: var(--panel); border: 1px solid var(--rule); border-radius: .5rem; font-size: .84rem; line-height: 1.55; }
pre code { background: none; padding: 0; }

.table-wrap { margin: 1.3rem 0; overflow-x: auto; border: 1px solid var(--rule); border-radius: .5rem; background: var(--panel); }
table { border-collapse: collapse; width: 100%; min-width: 34rem; font-size: .9rem; }
th, td { padding: .62rem .85rem; border-bottom: 1px solid var(--rule-soft); text-align: left; vertical-align: top; }
th { font: 700 .68rem/1.3 var(--mono); letter-spacing: .07em; text-transform: uppercase; color: var(--ink); }
td { color: var(--muted); }
tr:last-child td { border-bottom: 0; }
blockquote { margin: 1.2rem 0; padding: .1rem 0 .1rem 1.1rem; border-left: 2px solid var(--signal); color: var(--muted); }

details.folded { border-top: 1px solid var(--rule-soft); }
details.folded > summary { list-style: none; cursor: pointer; padding-block: clamp(1.6rem, 3vw, 2.4rem); display: flex; align-items: baseline; gap: .8rem; }
details.folded > summary::-webkit-details-marker { display: none; }
details.folded > summary h2 { margin: 0; font: 500 clamp(1.5rem, 3vw, 2.2rem)/1.1 var(--display); letter-spacing: -.03em; }
details.folded > summary .hint { margin-left: auto; color: var(--muted); font: 600 .72rem/1 var(--mono); letter-spacing: .1em; text-transform: uppercase; }
details.folded[open] > summary .hint::after { content: " —"; }
details.folded:not([open]) > summary .hint::after { content: " +"; }
details.folded > .prose { padding-bottom: clamp(2.4rem, 5vw, 4rem); }

footer.site { border-top: 1px solid var(--rule); padding-block: 2.6rem 3.4rem; color: var(--muted); font-size: .88rem; }
footer.site .row { display: flex; flex-wrap: wrap; gap: 1rem 1.6rem; align-items: baseline; }
footer.site .built { margin-left: auto; font: .78rem/1.5 var(--mono); }

@media (max-width: 760px) {
  .shell { width: calc(100% - 2rem); }
  .nav-links { gap: .8rem; font-size: .84rem; }
  .nav-links .hide-sm { display: none; }
}
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
`;

export function renderPage(doc: Doc, opts: { version: string; repo: string }): string {
  const navSections = doc.sections.filter((s) => !FOLDED.has(s.id)).slice(0, 5);
  const body = doc.sections
    .map((s) => {
      const html = `<div class="prose">${markdownToHtml(s.body)}</div>`;
      if (FOLDED.has(s.id)) {
        return `<details class="folded" id="${s.id}"><summary><h2>${escape(s.title)}</h2><span class="hint">Reference</span></summary>${html}</details>`;
      }
      return `<section class="section" id="${s.id}"><h2>${escape(s.title)}</h2>${html}</section>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(doc.title)} — a live code knowledge graph for agents</title>
<meta name="description" content="${escape(lede(doc.intro).slice(0, 180))}">
<meta property="og:title" content="${escape(doc.title)} — a live code knowledge graph for agents">
<meta property="og:description" content="${escape(lede(doc.intro).slice(0, 180))}">
<meta property="og:type" content="website">
<meta name="theme-color" content="#f4f1ea">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 18 18'%3E%3Cellipse cx='9' cy='14.5' rx='7' ry='2.5' fill='%231f6f5c' opacity='.9'/%3E%3Cellipse cx='9' cy='9.6' rx='5' ry='2.1' fill='%231f6f5c' opacity='.6'/%3E%3Cellipse cx='9' cy='5.6' rx='3' ry='1.8' fill='%231f6f5c' opacity='.35'/%3E%3C/svg%3E">
<style>${CSS}</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>

<header class="site">
  <div class="shell nav-row">
    <a class="brand" href="#main">
      <span class="mark" aria-hidden="true">◗</span>
      <span>${escape(doc.title)}</span>
      <span class="ver">v${escape(opts.version)}</span>
    </a>
    <nav class="nav-links" aria-label="Sections">
      ${navSections.map((s, i) => `<a class="${i > 2 ? "hide-sm" : ""}" href="#${s.id}">${escape(s.title)}</a>`).join("\n      ")}
      <a href="${escape(opts.repo)}">GitHub</a>
    </nav>
  </div>
</header>

<main id="main">
  <div class="shell hero">
    <p class="eyebrow">Local · SQLite · CLI, MCP, hooks and a web UI</p>
    <h1>${escape(doc.title)}</h1>
    <p class="lede">${marked.parseInline(lede(doc.intro)) as string}</p>
    <div class="hero-rest">${restOfIntro(doc.intro).map((p) => `<p>${marked.parseInline(p) as string}</p>`).join("")}</div>
    <div class="cta">
      <a class="button primary" href="#${doc.sections[0]?.id ?? "main"}">Install and start</a>
      <a class="button" href="${escape(opts.repo)}">Read the source</a>
    </div>
  </div>

  <div class="shell">
${body}
  </div>
</main>

<footer class="site">
  <div class="shell row">
    <span>${escape(doc.title)} v${escape(opts.version)}</span>
    <a href="${escape(opts.repo)}">GitHub</a>
    <span class="built">Generated from README.md · every command shown was run</span>
  </div>
</footer>
</body>
</html>
`;
}

if (import.meta.main) {
  const readme = readFileSync(join(project, "README.md"), "utf8");
  const doc = parseDoc(readme);
  const html = renderPage(doc, { version: pkg.version, repo: "https://github.com/TimMikeladze/sgx" });
  const dir = join(project, "site");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, "index.html");
  writeFileSync(out, html);
  console.log(`site/index.html · ${doc.sections.length} sections from README.md · ${(html.length / 1024).toFixed(1)} KB`);
}
