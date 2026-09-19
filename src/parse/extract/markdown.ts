import { Builder } from "./builder.ts";
import { TextContext, type TextExtractResult } from "./text.ts";

export function extractMarkdown(b: Builder, t: TextContext): TextExtractResult {
  const headings: { row: number; level: number; name: string; start: number; end: number }[] = [];
  for (let row = 0; row < t.lines.length; row++) {
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(t.lines[row]!);
    if (m) headings.push({ row, level: m[1]!.length, name: m[2]!, start: m.index, end: t.lines[row]!.length });
  }
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    let endRow = t.lines.length;
    for (let j = i + 1; j < headings.length; j++) if (headings[j]!.level <= h.level) { endRow = headings[j]!.row; break; }
    b.addSymbol({ node: t.blockSpan(h.row, endRow), anchor: t.lineSpan(h.row, h.start, h.end), name: h.name, kind: "section", signature: `${"#".repeat(h.level)} ${h.name}`, exported: true });
  }
  const link = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+['"][^'"]*['"])?\)/g;
  for (const m of t.source.matchAll(link)) {
    const source = m[1]!;
    if (/^(?:[a-z]+:|#|mailto:)/i.test(source)) continue;
    const span = t.span(m.index!, m.index! + m[0].length);
    b.addImport(span, { source, kind: "static", typeOnly: false, line: b.line(span), bindings: [] });
  }
  return {};
}
