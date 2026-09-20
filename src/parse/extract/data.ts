import { Builder, collapse } from "./builder.ts";
import { isLocalResource, TextContext, type TextExtractResult } from "./text.ts";

function decodeJsonString(raw: string): string | null {
  try { return JSON.parse(`"${raw}"`) as string; } catch { return null; }
}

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
  let partial = false;
  const re = /"((?:\\.|[^"\\])*)"\s*:\s*([\[{])/g;
  for (const m of t.source.matchAll(re)) {
    const name = decodeJsonString(m[1]!);
    if (name === null) { partial = true; continue; }
    const value = m.index! + m[0].lastIndexOf(m[2]!);
    containers.push({ start: m.index!, value, keyEnd: m.index! + m[0].indexOf(":")!, end: closing(t.source, value), name });
  }
  containers.sort((a, z) => a.start - z.start || z.end - a.end);
  for (const c of containers) b.addSymbol({ node: t.span(c.start, c.end), anchor: t.span(c.start, c.end), name: c.name, kind: "key", signature: c.name, exported: true });
  const refs = /"\$ref"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  for (const m of t.source.matchAll(refs)) {
    const source = decodeJsonString(m[1]!);
    if (source === null) { partial = true; continue; }
    if (!isLocalResource(source)) continue;
    const span = t.span(m.index!, m.index! + m[0].length);
    b.addImport(span, { source, kind: "static", typeOnly: false, line: b.line(span), bindings: [] });
  }
  try { JSON.parse(t.source); } catch { partial = true; }
  return { partial };
}

/**
 * Scalar keys are indexed to this nesting level and no deeper. A manifest is mostly values —
 * `runs-on: ubuntu-latest`, `image: postgres:16` — and those are what people search for, but a
 * deep tree would flood the graph with leaves nobody asks about.
 */
const SCALAR_LEVELS = 2;

export function extractYaml(b: Builder, t: TextContext): TextExtractResult {
  const rows: { row: number; indent: number; name: string; value: string }[] = [];
  for (let row = 0; row < t.lines.length; row++) {
    // A leading `-` opens a sequence item, not a key: `- uses: x` names no field called "- uses".
    const m = /^(\s*)([^\s#-][^:]*):(?:\s*(.*))?$/.exec(t.lines[row]!);
    if (m) rows.push({ row, indent: m[1]!.length, name: m[2]!.trim(), value: m[3]?.trim() ?? "" });
  }
  const indents: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    while (indents.length > 0 && indents[indents.length - 1]! >= r.indent) indents.pop();
    const level = indents.length;
    indents.push(r.indent);
    if (r.name === "$ref") {
      const source = r.value.replace(/^['"]|['"]$/g, "");
      if (isLocalResource(source)) {
        const span = t.lineSpan(r.row);
        b.addImport(span, { source, kind: "static", typeOnly: false, line: r.row + 1, bindings: [] });
      }
      continue;
    }
    if (r.value !== "") {
      if (level >= SCALAR_LEVELS) continue;
      const span = t.lineSpan(r.row);
      b.addSymbol({ node: span, anchor: span, name: r.name, kind: "key", signature: collapse(`${r.name}: ${r.value}`, 120), exported: true });
      continue;
    }
    let end = t.lines.length;
    for (let j = i + 1; j < rows.length; j++) if (rows[j]!.indent <= r.indent) { end = rows[j]!.row; break; }
    const region = t.blockSpan(r.row, end);
    b.addSymbol({ node: region, anchor: region, name: r.name, kind: "key", signature: `${r.name}:`, exported: true });
  }
  return {};
}
