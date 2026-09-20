import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import {
  figure,
  type Options,
  parseBlocks,
  parseDoc,
  REFERENCE,
  renderAgents,
  renderLlms,
  renderPage,
  renderPageMarkdown,
  renderReference,
  renderReferenceMarkdown,
  renderRobots,
  renderSitemap,
  resolve,
  slug,
  url,
} from "./build-site.ts";
import { PAGE, type Ref } from "./site-content.ts";
import { project } from "./process.ts";

const README = readFileSync(join(project, "README.md"), "utf8");
const OPTS: Options = { version: pkg.version, repo: "https://github.com/TimMikeladze/sgx" };
const committed = (name: string) => readFileSync(join(project, "site", name), "utf8");
/** The page without its code blocks: a `##` inside one is sample markdown, not unrendered syntax. */
const prose = (html: string) => html.replace(/<pre[\s\S]*?<\/pre>/g, "");

test("the README splits into a title, a hero and its sections", () => {
  const doc = parseDoc(README);
  expect(doc.title).toBe("sgx");
  expect(doc.intro).toContain("A live code knowledge graph");
  expect(doc.sections.length).toBeGreaterThan(5);
  expect(doc.sections.map((s) => s.title)).toContain("Install and start");
  // A `##` inside a fenced block is markdown, not a section boundary.
  expect(doc.sections.some((s) => s.title.startsWith("```"))).toBe(false);
  expect(doc.sections.every((s) => s.id === slug(s.title))).toBe(true);
  expect(doc.sections.every((s) => !s.body.startsWith("## "))).toBe(true);
});

test("fenced blocks do not split sections", () => {
  const doc = parseDoc(["# t", "", "lede", "", "## One", "", "```text", "## not a heading", "```", "", "## Two", "", "body"].join("\n"));
  expect(doc.sections.map((s) => s.title)).toEqual(["One", "Two"]);
  expect(doc.sections[0]!.body).toContain("## not a heading");
});

test("blocks carry the commands shown inside them", () => {
  const blocks = parseBlocks(["```text", "$ one --flag", "output", "", "$ two", "more", "```", "", "```sh", "plain", "```"].join("\n"));
  expect(blocks).toHaveLength(2);
  expect(blocks[0]!.commands).toEqual(["one --flag", "two"]);
  expect(blocks[0]!.text).toContain("output");
  expect(blocks[1]).toEqual({ lang: "sh", text: "plain", commands: [] });
});

test("a reference must name exactly one README block", () => {
  const blocks = parseBlocks(["```text", "$ a", "x", "```", "", "```text", "$ b", "shared", "```", "", "```text", "$ c", "shared", "```"].join("\n"));
  expect(resolve({ command: "a" }, blocks).text).toContain("x");
  expect(() => resolve({ command: "gone" }, blocks)).toThrow(/no README block shows/);
  expect(() => resolve({ contains: "shared", label: "l" }, blocks)).toThrow(/2 README blocks/);
});

test("every example the landing page shows is one the README really ran", () => {
  const blocks = parseBlocks(README);
  const refs: Ref[] = [PAGE.hero.block];
  for (const section of PAGE.sections) {
    if (section.kind === "steps") refs.push(...section.steps.map((s) => ({ command: s.command })));
    if (section.kind === "split" || section.kind === "start") refs.push(...section.panels);
    if (section.kind === "cards") refs.push(...section.cards.map((c) => c.block));
    if (section.kind === "annotated") refs.push(section.block);
    if (section.kind === "measured") {
      refs.push(section.block);
      // Figures printed as headline numbers are read out of that same block, never retyped.
      const block = resolve(section.block, blocks);
      for (const stat of section.stats) expect(figure(block, stat)).toMatch(/\d/);
    }
  }
  expect(refs.length).toBeGreaterThan(10);
  // `resolve` throws on a missing or ambiguous reference, which is the anti-drift guarantee.
  for (const ref of refs) expect(resolve(ref, blocks).text.length).toBeGreaterThan(0);
});

test("the landing page argues the case and hands the documentation on", () => {
  const doc = parseDoc(README);
  const html = renderPage(doc, { version: "9.9.9", repo: "https://example.invalid/sgx" });

  expect(html.startsWith("<!doctype html>")).toBe(true);
  expect(html).toContain("<title>sgx —");
  expect(html).toContain("v9.9.9");
  // The repository URL reaches the page through `href: "repo"`, never hard-coded in the content.
  expect(html).toContain('href="https://example.invalid/sgx"');
  for (const s of PAGE.sections) expect(html).toContain(`id="${s.id}"`);
  // Anchors on this page are its own; a section id is used once.
  expect(new Set(PAGE.sections.map((s) => s.id)).size).toBe(PAGE.sections.length);
  // The README's own sections live on the reference page now, and this page links to it.
  expect(html).toContain(`href="${REFERENCE}"`);
  expect(html).toContain(`href="${REFERENCE}#boundaries-and-spec-reconciliation"`);
  // Every cross-page link the content writes must land on a section the reference page renders.
  const ids = new Set(doc.sections.map((s) => s.id));
  for (const m of html.matchAll(new RegExp(`href="${REFERENCE}#([a-z0-9-]+)"`, "g"))) expect(ids).toContain(m[1]!);

  // Terminal output renders in a panel with the command on its bar, and the numbers are the run's.
  expect(html).toContain('<figure class="panel">');
  expect(html).toContain("<code>sgx context login --budget 200</code>");
  expect(html).toContain("522.45 ms");
  expect(prose(html)).not.toMatch(/^#{1,4} /m);
});

test("both pages carry the project's links, as icons in the chrome and as text in the columns", () => {
  const doc = parseDoc(README);
  for (const html of [renderPage(doc, OPTS), renderReference(doc, OPTS)]) {
    for (const item of PAGE.social) {
      const href = item.href === "repo" ? OPTS.repo : item.href;
      // Icons are decorative; the accessible name is the label, and it is the link's only text.
      expect(html).toContain(`href="${href}" title="${item.label}"`);
    }
    // A domain is a link, never a glyph: it reads as itself in the footer columns.
    expect(html).toContain('>linesofcode.dev');
    // One icon row in the header and one in the footer, and the header's are never hidden.
    expect(html.match(/<span class="icon-links">/g)).toHaveLength(2);
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    for (const item of PAGE.social.filter((s) => s.where.includes("header"))) {
      const href = item.href === "repo" ? OPTS.repo : item.href;
      expect(header).toContain(`href="${href}"`);
    }
  }
});

test("every section eyebrow carries its glyph", () => {
  const doc = parseDoc(README);
  const html = renderPage(doc, OPTS);
  // Every eyebrow opens with a glyph — one per section, one per card.
  const cards = PAGE.sections.filter((s) => s.kind === "cards").reduce((n, s) => n + (s.kind === "cards" ? s.cards.length : 0), 0);
  expect(html.match(/<p class="eyebrow[^"]*"><svg class="glyph"/g)).toHaveLength(PAGE.sections.length + cards);
  // The hero's three controls carry one each: the install chip, the disclosure, the solid link.
  expect(html.match(/class="control[^"]*"[^>]*>(<svg class="glyph")/g) ?? []).toHaveLength(3);
});

test("the reference page carries every README section", () => {
  const doc = parseDoc(README);
  const html = renderReference(doc, OPTS);

  expect(html).toContain("<title>sgx reference —");
  for (const s of doc.sections) {
    expect(html).toContain(`<section class="doc-section" id="${s.id}">`);
    expect(html).toContain(`<a href="#${s.id}">`);
  }
  expect(html).toContain("<code>sgx find login --limit 3</code>");
  // Tables render as tables, not as pipes, and no markdown heading syntax survives.
  expect(html).toContain("<table>");
  expect(prose(html)).not.toMatch(/^\| /m);
  expect(prose(html)).not.toMatch(/^#{1,4} /m);
  // It links back to the page that sent the reader here.
  expect(html).toContain('href="index.html"');
});

test("both pages are self-contained files", () => {
  const doc = parseDoc(README);
  for (const html of [renderPage(doc, OPTS), renderReference(doc, OPTS)]) {
    // The only script either page carries is the JSON-LD block, which runs nothing.
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain('<script type="application/ld+json">');
    // A canonical URL is metadata, not a fetch; nothing else may point at the network.
    expect(html.replace(/<link rel="canonical"[^>]*>/, "")).not.toMatch(/<link[^>]+href="https?:/);
    expect(html).not.toContain('src="http');
  }
});

test("markup in the README is escaped, never executed", () => {
  const doc = parseDoc(["# t", "", "lede", "", "## S", "", "```text", "$ echo x", "<script>alert(1)</script>", "```"].join("\n"));
  const page = { ...PAGE, sections: [], hero: { ...PAGE.hero, block: { command: "echo x" } as Ref } };
  for (const html of [renderPage(doc, { ...OPTS, page }), renderReference(doc, { ...OPTS, page })]) {
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  }
});


test("the card image is named absolutely and typed, so every unfurl can fetch it", () => {
  const doc = parseDoc(README);
  for (const html of [renderPage(doc, OPTS), renderReference(doc, OPTS)]) {
    for (const tag of ['property="og:image:type" content="image/png"', 'property="og:image:alt"', 'property="og:site_name"']) {
      expect(html).toContain(tag);
    }
    // Slack, LinkedIn and X all need an absolute image URL; X reads twitter:image first.
    expect(html).toContain(`<meta name="twitter:image" content="${url(OPTS, "og.png")}">`);
    expect(html).toMatch(/<meta property="og:image" content="https:\/\/[^"]+\.png">/);
  }
});

test("the head carries the metadata a reader and a crawler need", () => {
  const doc = parseDoc(README);
  for (const [path, html] of [
    ["index.html", renderPage(doc, OPTS)],
    [REFERENCE, renderReference(doc, OPTS)],
  ] as const) {
    const canonical = url(OPTS, path);
    expect(html).toContain(`<link rel="canonical" href="${canonical}">`);
    expect(html).toContain(`<meta property="og:url" content="${canonical}">`);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    // The card image is a real committed file, not a promise of one.
    expect(html).toContain(`<meta property="og:image" content="${url(OPTS, "og.png")}">`);
    for (const tag of ["og:title", "og:description", "og:type"]) expect(html).toContain(`property="${tag}"`);
    const description = html.match(/<meta name="description" content="([^"]*)">/)?.[1] ?? "";
    expect(description.length).toBeGreaterThan(40);
    expect(description.length).toBeLessThanOrEqual(180);
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]!);
    expect(ld.name).toBe("sgx");
    expect(ld.softwareVersion).toBe(OPTS.version);
    expect(ld.url).toBe(canonical);
    expect(ld.codeRepository).toBe(OPTS.repo);
  }
});

test("every composed section states its capability and names the option that turns it on", () => {
  const doc = parseDoc(README);
  const html = renderPage(doc, OPTS);
  for (const section of PAGE.sections) {
    expect(html).toContain(`id="${section.id}"`);
    if (!("lede" in section)) continue;
    // 1-3 sentences, at least one of which names a real flag, command or file in inline code.
    const sentences = section.lede.split(/(?<=[.!?])\s+(?=[A-Z`])/).length;
    expect(sentences).toBeLessThanOrEqual(4);
    expect(section.lede).toMatch(/`[^`]+`/);
  }
});

test("the agent-readable siblings are written from the same references", () => {
  const doc = parseDoc(README);
  const llms = renderLlms(doc, OPTS);
  // Every capability reaches llms.txt with its example, and the examples are the README's.
  for (const section of PAGE.sections) expect(llms).toContain(`## ${section.title.replace(/\.$/, "")}`);
  expect(llms).toContain("$ sgx find login --limit 3");
  expect(llms).toContain(url(OPTS, REFERENCE));

  const agents = renderAgents(doc, OPTS);
  expect(agents).toContain("bun link");
  expect(agents).toContain("| `find` |");
  expect(agents).toContain("sgx init --claude");

  const paths = ["index.html", REFERENCE, "llms.txt", "AGENTS.md"];
  const sitemap = renderSitemap(OPTS, paths);
  for (const path of paths) expect(sitemap).toContain(`<loc>${url(OPTS, path)}</loc>`);
  expect(renderRobots(OPTS)).toContain(`Sitemap: ${url(OPTS, "sitemap.xml")}`);
});

test("the committed site carries every file the sitemap names", () => {
  const sitemap = committed("sitemap.xml");
  for (const m of sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    // Clean URLs: the origin itself is index.html, and an extensionless page is <name>.html.
    const path = m[1]!.replace(`${PAGE.origin}/`, "");
    const name = path === "" ? "index.html" : /\.[a-z]+$/.test(path) ? path : `${path}.html`;
    expect(committed(name).length).toBeGreaterThan(0);
  }
});

test("the committed site is current with the README", () => {
  // Every example on both pages comes from the README, so a README edit without `bun run site`
  // leaves them stale.
  const doc = parseDoc(README);
  expect(committed("index.html")).toBe(renderPage(doc, OPTS));
  expect(committed(REFERENCE)).toBe(renderReference(doc, OPTS));
  expect(committed("llms.txt")).toBe(renderLlms(doc, OPTS));
  expect(committed("AGENTS.md")).toBe(renderAgents(doc, OPTS));
  expect(committed("robots.txt")).toBe(renderRobots(OPTS));
  expect(committed("index.md")).toBe(renderPageMarkdown(doc, OPTS));
  expect(committed("reference.md")).toBe(renderReferenceMarkdown(README));
});

test("the card image is committed at the size the head claims", () => {
  const png = readFileSync(join(project, "site", "og.png"));
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  // IHDR: width and height, big-endian, straight after the signature and the chunk header.
  expect(png.readUInt32BE(16)).toBe(1200);
  expect(png.readUInt32BE(20)).toBe(630);
});

test("the hero offers the install command, the agent files and one solid control", () => {
  const doc = parseDoc(README);
  const html = renderPage(doc, OPTS);
  const hero = html.slice(html.indexOf('class="section hero"'), html.indexOf("</main>"));
  // The install command is a `code` the reader selects: the page ships no script to copy it.
  expect(hero).toContain(`<code>${PAGE.hero.install}</code>`);
  for (const file of PAGE.hero.agents) expect(hero).toContain(`href="${file.href}"`);
  expect(hero).toContain(`>${PAGE.hero.primary.text}</span></a>`);
  expect(hero).toContain(`Currently v${OPTS.version}`);
  // One h1, and the product mark above it.
  expect(html.match(/<h1>/g)).toHaveLength(1);
  expect(hero).toContain('class="mark-lg"');
});

test("the header leads with the brand and the footer with the credit", () => {
  const doc = parseDoc(README);
  for (const [current, html] of [
    ["index.html", renderPage(doc, OPTS)],
    [REFERENCE, renderReference(doc, OPTS)],
  ] as const) {
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    // No call-to-action button in the header: the hero's action row is the CTA.
    expect(header).not.toContain("control--solid");
    // The current page's nav link says so, and a link that leaves the site carries one mark.
    expect(header).toContain(`aria-current="page"`);
    expect(header).toContain(`href="${OPTS.repo}">Source <span class="ext" aria-hidden="true">↗</span>`);
    expect(header).toContain(current === "index.html" ? 'href="index.html"' : `href="${REFERENCE}"`);

    const footer = html.slice(html.indexOf("<footer"));
    expect(footer).toContain('<p class="credit">');
    for (const column of PAGE.footer.columns) {
      expect(footer).toContain(`<h2>${column.heading}</h2>`);
      for (const l of column.links) expect(footer).toContain(`>${l.label}`);
    }
  }
});
