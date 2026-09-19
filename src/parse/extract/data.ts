import { Builder } from "./builder.ts";
import { TextContext, type TextExtractResult } from "./text.ts";

function closing(source: string, start: number): number {
  const open = source[start]!;
  const close = open === "{" ? "}" : "]";
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < source.length; i++) {
    const c = source[i]!;
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return i + 1;
  }
  return source.length;
}

export function extractJson(b: Builder, t: TextContext): TextExtractResult {
  const containers: { start: number; value: number; keyEnd: number; end: number; name: string }[] = [];
  const re = /"((?:\\.|[^"\\])*)"\s*:\s*([\[{])/g;
  for (const m of t.source.matchAll(re)) {
    const value = m.index! + m[0].lastIndexOf(m[2]!);
    containers.push({ start: m.index!, value, keyEnd: m.index! + m[0].indexOf(":")!, end: closing(t.source, value), name: JSON.parse(`"${m[1]}"`) });
  }
  containers.sort((a, z) => a.start - z.start || z.end - a.end);
  for (const c of containers) b.addSymbol({ node: t.span(c.start, c.end), anchor: t.span(c.start, c.end), name: c.name, kind: "key", signature: c.name, exported: true });
  const refs = /"\$ref"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  for (const m of t.source.matchAll(refs)) {
    const source = JSON.parse(`"${m[1]}"`) as string;
    if (!/^(?:\.|\/)/.test(source)) continue;
    const span = t.span(m.index!, m.index! + m[0].length);
    b.addImport(span, { source, kind: "static", typeOnly: false, line: b.line(span), bindings: [] });
  }
  let partial = false;
  try { JSON.parse(t.source); } catch { partial = true; }
  return { partial };
}

export function extractYaml(b: Builder, t: TextContext): TextExtractResult {
  const rows: { row: number; indent: number; name: string; value: string }[] = [];
  for (let row = 0; row < t.lines.length; row++) {
    const m = /^(\s*)([^\s#][^:]*):(?:\s*(.*))?$/.exec(t.lines[row]!);
    if (m) rows.push({ row, indent: m[1]!.length, name: m[2]!.trim(), value: m[3]?.trim() ?? "" });
  }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.name === "$ref") {
      if (/^(?:\.|\/)/.test(r.value)) {
        const span = t.lineSpan(r.row);
        b.addImport(span, { source: r.value.replace(/^['"]|['"]$/g, ""), kind: "static", typeOnly: false, line: r.row + 1, bindings: [] });
      }
      continue;
    }
    if (r.value !== "") continue;
    let end = t.lines.length;
    for (let j = i + 1; j < rows.length; j++) if (rows[j]!.indent <= r.indent) { end = rows[j]!.row; break; }
    b.addSymbol({ node: t.blockSpan(r.row, end), anchor: t.lineSpan(r.row), name: r.name, kind: "key", signature: `${r.name}:`, exported: true });
  }
  return {};
}
