import { Builder, collapse } from "./builder.ts";
import { extractFrontMatter, frontMatter } from "./frontmatter.ts";
import type { DocLink } from "../types.ts";
import { TextContext, type TextExtractResult } from "./text.ts";

const FENCE = /^(\s*)(?:```|~~~)(.*)$/;
const LINK = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+['"][^'"]*['"])?\)/g;

/** A fenced block's info string can name the file it came from: ```ts src/auth/login.ts */
function infoPath(info: string): string | null {
  const parts = info.trim().split(/\s+/).slice(1);
  for (const part of parts) {
    const value = part.replace(/^title=|^file=/, "").replace(/^['"]|['"]$/g, "");
    if (/^[\w./-]+\.[A-Za-z0-9]+$/.test(value) && value.includes("/")) return value;
  }
  return null;
}

/** Rows inside a fenced block, so a `#` in a code sample is never a heading. */
function fencedRows(lines: readonly string[]): Set<number> {
  const inside = new Set<number>();
  let open: string | null = null;
  for (let row = 0; row < lines.length; row++) {
    const m = FENCE.exec(lines[row] ?? "");
    if (m) {
      if (open === null) open = m[2] ?? "";
      else open = null;
      inside.add(row);
      continue;
    }
    if (open !== null) inside.add(row);
  }
  return inside;
}

export function extractMarkdown(b: Builder, t: TextContext): TextExtractResult {
  const fm = frontMatter(t.lines);
  const meta = fm ? extractFrontMatter(b, t, fm) : undefined;
  const bodyStart = fm ? fm.endRow : 0;
  const fenced = fencedRows(t.lines);

  const headings: { row: number; level: number; name: string }[] = [];
  for (let row = bodyStart; row < t.lines.length; row++) {
    if (fenced.has(row)) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(t.lines[row]!);
    if (m) headings.push({ row, level: m[1]!.length, name: m[2]! });
  }
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    let endRow = t.lines.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= h.level) {
        endRow = headings[j]!.row;
        break;
      }
    }
    const region = t.blockSpan(h.row, endRow);
    b.addSymbol({ node: region, anchor: region, name: h.name, kind: "section", signature: `${"#".repeat(h.level)} ${h.name}`, exported: true });
  }

  // Links stay imports, as they always were; they are also the strongest kind of doc link.
  const links: DocLink[] = [];
  for (const m of t.source.matchAll(LINK)) {
    const target = m[1]!;
    if (/^(?:[a-z]+:|#|mailto:)/i.test(target)) continue;
    const span = t.span(m.index!, m.index! + m[0].length);
    b.addImport(span, { source: target, kind: "static", typeOnly: false, line: b.line(span), bindings: [] });
    const hash = target.indexOf("#");
    links.push({
      path: hash < 0 ? target : target.slice(0, hash),
      symbol: hash < 0 ? null : target.slice(hash + 1) || null,
      confidence: 0.9,
      line: b.line(span),
    });
  }
  for (let row = 0; row < t.lines.length; row++) {
    const m = FENCE.exec(t.lines[row] ?? "");
    const path = m && infoPath(m[2] ?? "");
    if (path) links.push({ path, symbol: null, confidence: 0.7, line: row + 1 });
  }

  return { doc: meta, docLinks: links };
}

/**
 * A Markdown file used to carry no module doc at all, which left every document unranked by search
 * and unreadable in a context pack. Front matter first, then the opening paragraph.
 */
export function markdownModuleDoc(source: string): string {
  const lines = source.split("\n");
  const fm = frontMatter(lines);
  if (fm) {
    const pick = (key: string) => fm.rows.find((r) => r.indent === 0 && r.name.toLowerCase() === key)?.value.replace(/^['"]|['"]$/g, "").trim() ?? "";
    const declared = [pick("title"), pick("description") || pick("summary")].filter(Boolean).join(" — ");
    if (declared !== "") return collapse(declared);
  }
  // The opening heading, then the paragraph under it — the two lines a reader would quote.
  const parts: string[] = [];
  let row = fm ? fm.endRow : 0;
  const next = (): string | null => {
    while (row < lines.length) {
      const line = lines[row]!.trim();
      row++;
      if (line !== "") return line;
    }
    return null;
  };
  const first = next();
  if (first === null || first.startsWith("```") || first.startsWith("~~~")) return collapse(first ?? "");
  if (/^#{1,6}\s/.test(first)) {
    parts.push(first.replace(/^#{1,6}\s+/, "").replace(/\s*#*\s*$/, ""));
    const lead = next();
    if (lead === null || /^#{1,6}\s/.test(lead) || lead.startsWith("```") || lead.startsWith("~~~")) return collapse(parts.join(" "));
    parts.push(lead);
  } else parts.push(first);
  for (; row < lines.length; row++) {
    const line = lines[row]!.trim();
    if (line === "" || line.startsWith("```") || line.startsWith("~~~") || /^#{1,6}\s/.test(line)) break;
    parts.push(line);
  }
  return collapse(parts.join(" "));
}
