import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import {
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
import { SCREENS, THEMES } from "./site-screens.ts";
import { project } from "./process.ts";

const README = readFileSync(join(project, "README.md"), "utf8");
const OPTS: Options = { version: pkg.version, repo: "https://github.com/TimMikeladze/sgx" };
const committed = (name: string) => readFileSync(join(project, "site", name), "utf8");
/** The page without its code blocks: a `##` inside one is sample markdown, not unrendered syntax. */
const prose = (html: string) => html.replace(/<pre[\s\S]*?<\/pre>/g, "");

test("the README splits into a title, a hero and its sections", () => {
  const doc = parseDoc(README);
  expect(doc.title).toBe("sgx");
  expect(doc.intro).toContain("keeps what a team learns about its code");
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
  const refs: Ref[] = [];
  for (const section of PAGE.sections) {
    if (section.kind === "split" || section.kind === "start") refs.push(...section.panels);
    if ((section.kind === "flow" || section.kind === "tiles") && section.panels) refs.push(...section.panels);
    if (section.kind === "graph") refs.push(section.block);
    if (section.kind === "cards") refs.push(...section.cards.map((c) => c.block));
    if (section.kind === "annotated") refs.push(section.block);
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
  expect(html).toContain(`href="${REFERENCE}#limitations"`);
  // Every cross-page link the content writes must land on a section the reference page renders.
  const ids = new Set(doc.sections.map((s) => s.id));
  for (const m of html.matchAll(new RegExp(`href="${REFERENCE}#([a-z0-9-]+)"`, "g"))) expect(ids).toContain(m[1]!);

  // Terminal output renders in a panel with the command on its bar, and the numbers are the run's.
  expect(html).toContain('<figure class="panel">');
  expect(html).toContain("<code>sgx graph src/auth/login.ts#login</code>");
  expect(html).toContain("<code>sgx handoff c0ffee00</code>");
  expect(prose(html)).not.toMatch(/^#{1,4} /m);
});

test("both pages carry the project's links, as icons in the chrome and as text in the columns", () => {
  const doc = parseDoc(README);
  expect(PAGE.social.map((s) => s.icon as string)).toEqual(["github", "x", "linkedin", "discord"]);
  for (const html of [renderPage(doc, OPTS), renderReference(doc, OPTS)]) {
    for (const item of PAGE.social) {
      const href = item.href === "repo" ? OPTS.repo : item.href;
      // Icons are decorative; the accessible name is the label, and it is the link's only text.
      expect(html).toContain(`href="${href}" title="${item.label}"`);
    }
    // A domain is a link, never a glyph: it reads as itself in the footer columns.
    expect(html).toContain(">linesofcode.dev");
    // One icon row in the header and one in the footer.
    expect(html.match(/<span class="icon-links">/g)).toHaveLength(2);
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    const footer = html.slice(html.indexOf("<footer"));
    // Header icons: github, x, linkedin, in that order, outside the collapsing text nav, and no byline.
    const icons = (part: string) => part.match(/<span class="icon-links">([\s\S]*?)<\/a><\/span>/)?.[1] ?? "";
    const headerNames = [...icons(header).matchAll(/<span class="sr-only">([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(headerNames).toEqual(PAGE.social.filter((s) => s.where.includes("header")).map((s) => s.label));
    expect(headerNames.map((n) => n!.split(" on ")[1])).toEqual(["GitHub", "X", "LinkedIn"]);
    expect(header.indexOf('class="icon-links"')).toBeGreaterThan(header.indexOf("</nav>"));
    expect(header).not.toContain("by <a");
    expect(header).not.toContain("by linesofcode");
    // The footer carries the same four, with Discord last.
    const footerNames = [...icons(footer).matchAll(/<span class="sr-only">([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(footerNames.map((n) => n!.split(" on ")[1])).toEqual(["GitHub", "X", "LinkedIn", "Discord"]);
  }
});

test("both token sets ship, the toggle cycles three states and persists under one key", () => {
  const doc = parseDoc(README);
  for (const html of [renderPage(doc, OPTS), renderReference(doc, OPTS)]) {
    expect(html).toContain(":root {\n  color-scheme: dark;");
    expect(html).toContain(':root[data-theme="light"] {');
    expect(html).toContain('@media (prefers-color-scheme: light) {\n  :root:not([data-theme="dark"]):not([data-theme="light"])');
    expect(html).toContain('<meta name="theme-color" content="#060606" media="(prefers-color-scheme: dark)">');
    expect(html).toContain('<meta name="theme-color" content="#fcfcfc" media="(prefers-color-scheme: light)">');
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    expect(header).toContain('id="theme-toggle"');
    expect(header).toContain('aria-label="Theme: system. Click to change"');
    for (const g of ["ti-monitor", "ti-moon", "ti-sun"]) expect(header).toContain(g);
    // The toggle sits after the icon links and never inside the collapsing text nav.
    expect(header.indexOf("theme-toggle")).toBeGreaterThan(header.indexOf('class="icon-links"'));
    expect(html).toContain('"sgx-theme"');
    expect(html).toContain('["system", "dark", "light"]');
    // The boot script is in the head, ahead of the stylesheet, so a stored theme never flashes.
    expect(html.indexOf("localStorage.getItem")).toBeLessThan(html.indexOf("<style>"));
  }
});

// oklch(L 0 0) is a grey: linearise L^3, then gamma-encode, for a relative luminance.
const luminance = (l: number, alpha = 1, over = 1): number => {
  const y = l ** 3;
  const v = y <= 0.0031308 ? 12.92 * y : 1.055 * y ** (1 / 2.4) - 0.055;
  const mixed = v * alpha + over * (1 - alpha);
  return mixed <= 0.04045 ? mixed / 12.92 : ((mixed + 0.055) / 1.055) ** 2.4;
};
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

test("body and --soft text pass 4.5:1 against the page in both schemes", () => {
  const doc = parseDoc(README);
  const css = renderPage(doc, OPTS).match(/<style>([\s\S]*?)<\/style>/)![1]!;
  const light = css.match(/:root\[data-theme="light"\] \{([\s\S]*?)\n\}/)![1]!;
  const dark = css.match(/:root \{([\s\S]*?)\n\}/)![1]!;
  const token = (block: string, name: string) => Number(block.match(new RegExp(`--${name}: oklch\\(([\\d.]+)%`))![1]) / 100;
  for (const [scheme, block] of [["dark", dark], ["light", light]] as const) {
    const paper = luminance(token(block, "paper"));
    for (const name of ["body", "soft", "ink"]) {
      expect(contrast(luminance(token(block, name)), paper), `${scheme} --${name}`).toBeGreaterThanOrEqual(4.5);
    }
    // Text sitting on the alternating band and on raised chips must pass too.
    for (const surface of ["band", "raise"]) {
      expect(contrast(luminance(token(block, "soft")), luminance(token(block, surface))), `${scheme} soft on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test("every in-page nav link lands on a section that exists", () => {
  const html = renderPage(parseDoc(README), OPTS);
  const ids = new Set(PAGE.sections.map((s) => s.id));
  for (const l of PAGE.nav) {
    expect(l.href.startsWith("#")).toBe(true);
    expect(ids.has(l.href.slice(1)), l.href).toBe(true);
    expect(html).toContain(`href="${l.href}"`);
  }
});

test("sections carry no eyebrow; the H2 is the label", () => {
  const doc = parseDoc(README);
  const html = renderPage(doc, OPTS);
  expect(html).not.toContain('class="eyebrow');
  // Every section is landmarked by its own H2, and every H2 is terse: <= 6 words, sentence case, no full stop.
  for (const section of PAGE.sections) {
    expect(html).toContain(`<section class="section`);
    expect(html).toContain(`id="${section.id}" aria-labelledby="${section.id}-title"`);
    expect(html).toContain(`<h2 id="${section.id}-title">`);
    expect(section.title.split(/\s+/).length, section.title).toBeLessThanOrEqual(6);
    expect(section.title.endsWith(".")).toBe(false);
  }
  expect(PAGE.hero.headline.split(/\s+/).length).toBeLessThanOrEqual(8);
  expect(PAGE.hero.headline.endsWith(".")).toBe(false);
  // The hero's three controls carry one glyph each: the install chip, the disclosure, the solid link.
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
  expect(html).toContain("<code>sgx brief src/auth/login.ts</code>");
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
    // Three scripts, all inline: the JSON-LD (runs nothing), the theme boot, and the toggle/copy handlers.
    // Screenshots are files beside the page (`screens/`), never fetched from another host.
    expect(html.match(/<script/g)).toHaveLength(3);
    expect(html).toContain('<script type="application/ld+json">');
    const inlineScripts = [...html.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)].map((m) => m[1]!);
    expect(inlineScripts).toHaveLength(2);
    for (const code of inlineScripts) expect(code.split("\n").length).toBeLessThan(30);
    // A canonical URL is metadata, not a fetch; nothing else may point at the network.
    expect(html.replace(/<link rel="canonical"[^>]*>/, "")).not.toMatch(/<link[^>]+href="https?:/);
    expect(html).not.toContain('src="http');
  }
});

test("markup in the README is escaped, never executed", () => {
  const doc = parseDoc(["# t", "", "lede", "", "## S", "", "```text", "$ echo x", "<script>alert(1)</script>", "```"].join("\n"));
  const page = { ...PAGE, sections: [{ kind: "split" as const, id: "s", title: "S", lede: "`x`.", notes: [], panels: [{ command: "echo x" } as Ref] }] };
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
    expect(description.length).toBeLessThanOrEqual(160);
    expect(description.endsWith(".")).toBe(true);
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]!);
    expect(ld.name).toBe("sgx");
    expect(ld.softwareVersion).toBe(OPTS.version);
    expect(ld.url).toBe(canonical);
    expect(ld.codeRepository).toBe(OPTS.repo);
  }
});

test("every composed section states its capability in at most three sentences", () => {
  const doc = parseDoc(README);
  const html = renderPage(doc, OPTS);
  for (const section of PAGE.sections) {
    expect(html).toContain(`id="${section.id}"`);
    if (!("lede" in section)) continue;
    // The lede says what the reader gets in plain words; the command goes in the example below it.
    const sentences = section.lede.split(/(?<=[.!?])\s+(?=[A-Z`])/).length;
    expect(sentences).toBeLessThanOrEqual(3);
  }
});

test("the agent-readable siblings are written from the same references", () => {
  const doc = parseDoc(README);
  const llms = renderLlms(doc, OPTS);
  // Every capability reaches llms.txt with its example, and the examples are the README's.
  for (const section of PAGE.sections) expect(llms).toContain(`## ${section.title}`);
  expect(llms).toContain("$ sgx review");
  expect(llms).toContain(url(OPTS, REFERENCE));

  const agents = renderAgents(doc, OPTS);
  expect(agents).not.toContain("bun link");
  expect(agents).toContain("- `ask`:");
  expect(agents).toContain("bunx sgx.sh init --claude");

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
  const hero = html.slice(html.indexOf('class="section hero"'), html.indexOf('<section class="section'));
  // The install command is a button with an accessible name, and it copies exactly the command shown.
  expect(hero).toContain(`data-copy="${PAGE.hero.install}" aria-label="Copy install command: ${PAGE.hero.install}"`);
  expect(hero).toContain(`<code>${PAGE.hero.install}</code>`);
  // Production install: no checkout, no link, no build step anywhere on the page.
  expect(PAGE.hero.install).toMatch(/^bunx sgx\.sh /);
  expect(html).not.toMatch(/bun link|bun run build|from a checkout/);
  expect(hero).toContain("data-copy-url");
  for (const file of PAGE.hero.agents) expect(hero).toContain(`href="${file.href}"`);
  expect(hero).toContain(`>${PAGE.hero.primary.text}</span></a>`);
  expect(hero).toContain(`Currently v${OPTS.version}`);
  // One h1, and the product mark above it.
  expect(html.match(/<h1>/g)).toHaveLength(1);
  expect(hero).toContain('class="mark-lg"');
  // The hero is the mark, the H1, the lede, the action row and the version line: no panel beside it.
  expect(hero).not.toContain('class="panel"');
  // One real link in the lede: the dependency.
  expect(PAGE.hero.lede.match(/\]\(https:\/\//g)?.length).toBeGreaterThanOrEqual(1);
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
    expect(footer).toContain("linesofcode");
    expect(footer).toContain(PAGE.footer.copyright);
    for (const column of PAGE.footer.columns) {
      expect(footer).toContain(`<h2>${column.heading}</h2>`);
      for (const l of column.links) expect(footer).toContain(`>${l.label}`);
    }
  }
});

test("benchmark figures are printed as the README or the agents doc states them", () => {
  // Both numbers of a figure sit in one paragraph or table row there, so neither is a stray match.
  const paragraphs = (README + "\n\n" + readFileSync(join(project, "docs", "v2", "agents.md"), "utf8")).split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " "));
  const figures = PAGE.sections.flatMap((s) => (s.kind === "figures" ? s.figures : []));
  expect(figures.length).toBeGreaterThan(0);
  for (const f of figures) {
    expect(paragraphs.some((p) => p.includes(f.value) && p.includes(f.against)), `${f.value} against ${f.against}`).toBe(true);
  }
});

test("the graph diagram draws what sgx graph printed, label for label", () => {
  const blocks = parseBlocks(README);
  const graphs = PAGE.sections.filter((s) => s.kind === "graph");
  expect(graphs.length).toBeGreaterThan(0);
  for (const section of graphs) {
    const block = resolve(section.block, blocks).text;
    expect(block).toContain(`symbol ${section.center.name}`);
    expect(block).toContain(`${section.center.kind} in `);
    expect(block).toContain(section.center.detail);
    // `sgx graph` prints a group label flush left and its items indented under it.
    const printed = new Map<string, string[]>();
    let label = "";
    for (const line of block.split("\n")) {
      if (/^\S/.test(line)) printed.set((label = line.trim()), []);
      else if (line.trim()) printed.get(label)?.push(line.trim());
    }
    for (const g of section.groups) {
      const under = printed.get(g.label);
      expect(under, g.label).toBeDefined();
      for (const item of g.items) expect(under!.some((l) => l === item || l.startsWith(`${item}  `)), `${item} under ${g.label}`).toBe(true);
    }
  }
});

test("every screenshot is a committed file with its size and a description", () => {
  const html = renderPage(parseDoc(README), OPTS);
  const shots = PAGE.sections.flatMap((s) => ("shot" in s && s.shot ? [s.shot] : []));
  expect(shots.length).toBeGreaterThan(3);
  // scripts/site-screens.ts captures exactly the screenshots the page shows.
  expect(new Set(shots.map((s) => s.src))).toEqual(new Set(Object.keys(SCREENS)));
  for (const shot of shots) {
    expect(shot.alt.length).toBeGreaterThan(30);
    for (const theme of THEMES) {
      expect(readFileSync(join(project, "site", "screens", `${shot.src}-${theme}.jpg`)).length).toBeGreaterThan(10_000);
      expect(html).toContain(`<img class="s-${theme}" src="screens/${shot.src}-${theme}.jpg" width="1440" height="900" alt="`);
    }
  }
  // Below the fold, so each loads only when scrolled to; the other theme's copy stays hidden and unfetched.
  expect(html.match(/<img [^>]*loading="lazy"/g)?.length).toBe(shots.length * THEMES.length);
  expect(html).toContain(':root[data-theme="light"] .shot .s-dark { display: none; }');
});

test("diagrams label every arrow", () => {
  const flows = PAGE.sections.filter((s) => s.kind === "flow");
  expect(flows.length).toBeGreaterThan(0);
  for (const section of flows) {
    // Every box but the last leads somewhere, and the arrow says what passes along it.
    for (const stage of section.stages.slice(0, -1)) expect(stage.edge, stage.title).toBeTruthy();
    expect(section.stages.at(-1)!.edge).toBeUndefined();
  }
});
