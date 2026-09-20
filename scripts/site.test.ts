import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { parseDoc, renderPage, slug } from "./build-site.ts";
import { project } from "./process.ts";

const README = readFileSync(join(project, "README.md"), "utf8");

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

test("the page carries the README's content and nothing invented", () => {
  const doc = parseDoc(README);
  const html = renderPage(doc, { version: "9.9.9", repo: "https://example.invalid/sgx" });

  expect(html.startsWith("<!doctype html>")).toBe(true);
  expect(html).toContain("<title>sgx —");
  expect(html).toContain("v9.9.9");
  expect(html).toContain("https://example.invalid/sgx");
  // Every section reaches the page, as a section or a folded reference block.
  for (const s of doc.sections) expect(html).toContain(`id="${s.id}"`);

  // A `$` command line becomes a framed terminal with the command on its bar.
  expect(html).toContain('<figure class="frame">');
  expect(html).toContain("<code>sgx find login --limit 3</code>");
  // Tables render as tables, not as pipes.
  expect(html).toContain("<table>");
  expect(html).not.toMatch(/^\| /m);
  // No markdown heading syntax survives into the output.
  expect(html).not.toMatch(/^#{1,4} /m);

  // Self-contained: no script tag, no network asset.
  expect(html).not.toContain("<script");
  expect(html).not.toMatch(/<link[^>]+href="https?:/);
  expect(html).not.toContain("src=\"http");
});

test("markup in the README is escaped, never executed", () => {
  const doc = parseDoc(["# t", "", "lede", "", "## S", "", "```text", "$ echo x", "<script>alert(1)</script>", "```"].join("\n"));
  const html = renderPage(doc, { version: "1", repo: "https://example.invalid" });
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).not.toContain("<script>alert(1)</script>");
});

test("the committed site is current with the README", () => {
  // The page has no prose of its own, so a README edit without `bun run site` leaves it stale.
  const doc = parseDoc(README);
  const expected = renderPage(doc, { version: pkg.version, repo: "https://github.com/TimMikeladze/sgx" });
  const committed = readFileSync(join(project, "site", "index.html"), "utf8");
  expect(committed).toBe(expected);
});
