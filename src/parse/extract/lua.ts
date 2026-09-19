import { Builder } from "./builder.ts";
import { TextContext, type TextExtractResult } from "./text.ts";

export function extractLua(b: Builder, t: TextContext): TextExtractResult {
  for (let row = 0; row < t.lines.length; row++) {
    const line = t.lines[row]!;
    for (const m of line.matchAll(/\brequire\s*\(?\s*["']([^"']+)["']\s*\)?/g)) {
      const span = t.lineSpan(row, m.index!, m.index! + m[0].length);
      b.addImport(span, { source: m[1]!, kind: "require", typeOnly: false, line: row + 1, bindings: [] });
    }
    const fn = /^\s*(?:local\s+)?function\s+([\w.:]+)\s*(\([^)]*\))/.exec(line);
    if (!fn) continue;
    const raw = fn[1]!;
    const parts = raw.split(/[.:]/);
    const name = parts.pop()!;
    const qualname = parts.length ? `${parts.join(".")}.${name}` : name;
    let endRow = row + 1;
    if (!/\bend\s*$/.test(line.slice(fn.index + fn[0].length))) {
      while (endRow < t.lines.length && !/^\s*end\b/.test(t.lines[endRow]!)) endRow++;
      endRow = Math.min(t.lines.length, endRow + 1);
    }
    const node = t.blockSpan(row, endRow);
    b.addSymbol({ node, anchor: node, name, kind: "function", signature: `${name}${fn[2]}`, exported: !/^\s*local\b/.test(line), ...(parts.length ? { parent: 0, qualname } : {}) });
    const body = t.source.slice(node.startIndex + fn[0].length, node.endIndex);
    for (const call of body.matchAll(/\b([A-Za-z_]\w*(?:[.:][A-Za-z_]\w*)*)\s*\(/g)) {
      if (/^(?:if|for|while|function|require)$/.test(call[1]!)) continue;
      const p = call[1]!.split(/[.:]/), called = p.pop()!;
      const span = t.span(node.startIndex + fn[0].length + call.index!, node.startIndex + fn[0].length + call.index! + call[0].length);
      b.addRef(span, called, "call", p.length ? p.join(".") : null);
    }
    row = endRow - 1;
  }
  return {};
}
