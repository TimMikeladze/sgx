import { Builder, collapse } from "./builder.ts";
import { TextContext, type TextExtractResult } from "./text.ts";

interface Token {
  kind: "name" | "punct" | "spread" | "string";
  value: string;
  start: number;
  end: number;
}

const SCALARS = new Set(["ID", "String", "Int", "Float", "Boolean"]);
const DECLARATIONS = new Set(["type", "interface", "input", "enum", "scalar", "union", "schema", "directive"]);
const OPERATIONS = new Set(["query", "mutation", "subscription"]);

function tokens(source: string): { items: Token[]; partial: boolean } {
  const items: Token[] = [];
  const stack: string[] = [];
  let partial = false;
  for (let i = 0; i < source.length;) {
    const c = source[i]!;
    if (/\s|,/.test(c)) { i++; continue; }
    if (c === "#") {
      const nl = source.indexOf("\n", i);
      i = nl < 0 ? source.length : nl + 1;
      continue;
    }
    if (source.startsWith("...", i)) {
      items.push({ kind: "spread", value: "...", start: i, end: i + 3 });
      i += 3;
      continue;
    }
    if (c === '"') {
      const triple = source.startsWith('"""', i);
      const start = i;
      i += triple ? 3 : 1;
      let closed = false;
      while (i < source.length) {
        if (triple ? source.startsWith('"""', i) : source[i] === '"') {
          i += triple ? 3 : 1;
          closed = true;
          break;
        }
        if (!triple && source[i] === "\\") i += 2;
        else i++;
      }
      if (!closed) partial = true;
      items.push({ kind: "string", value: source.slice(start, i), start, end: i });
      continue;
    }
    const name = /^[_A-Za-z][_0-9A-Za-z]*/.exec(source.slice(i));
    if (name) {
      items.push({ kind: "name", value: name[0], start: i, end: i + name[0].length });
      i += name[0].length;
      continue;
    }
    if ("{}()[]".includes(c)) {
      const pairs: Record<string, string> = { "}": "{", ")": "(", "]": "[" };
      if ("{([".includes(c)) stack.push(c);
      else if (stack.pop() !== pairs[c]) partial = true;
    }
    items.push({ kind: "punct", value: c, start: i, end: i + 1 });
    i++;
  }
  if (stack.length > 0) partial = true;
  return { items, partial };
}

function closeOf(items: readonly Token[], open: number): number {
  const pair: Record<string, string> = { "{": "}", "(": ")", "[": "]" };
  const want = pair[items[open]?.value ?? ""];
  if (!want) return open;
  let depth = 0;
  for (let i = open; i < items.length; i++) {
    if (items[i]!.value === items[open]!.value) depth++;
    else if (items[i]!.value === want && --depth === 0) return i;
  }
  return items.length - 1;
}

function nextName(items: readonly Token[], at: number): number {
  for (let i = at; i < items.length; i++) if (items[i]!.kind === "name") return i;
  return -1;
}

function blockOpen(items: readonly Token[], at: number): number {
  for (let i = at; i < items.length; i++) {
    if (items[i]!.value === "{") return i;
    if (i > at && items[i]!.kind === "name" && (DECLARATIONS.has(items[i]!.value) || OPERATIONS.has(items[i]!.value) || items[i]!.value === "fragment")) return -1;
  }
  return -1;
}

function fieldStarts(items: readonly Token[], open: number, close: number): number[] {
  const out: number[] = [];
  let braces = 0, parens = 0, brackets = 0;
  for (let i = open + 1; i < close; i++) {
    const t = items[i]!;
    if (t.value === "{") { braces++; continue; }
    if (t.value === "}") { braces--; continue; }
    if (t.value === "(") { parens++; continue; }
    if (t.value === ")") { parens--; continue; }
    if (t.value === "[") { brackets++; continue; }
    if (t.value === "]") { brackets--; continue; }
    if (braces !== 0 || parens !== 0 || brackets !== 0 || t.kind !== "name") continue;
    const next = items[i + 1];
    if (next?.value === ":") out.push(i);
    else if (next?.value === "(") {
      const endArgs = closeOf(items, i + 1);
      if (items[endArgs + 1]?.value === ":") out.push(i);
    }
  }
  return out;
}

function addTypeRefs(b: Builder, t: TextContext, items: readonly Token[], start: number, end: number): void {
  for (let i = start; i < end; i++) {
    const tok = items[i]!;
    if (tok.kind !== "name" || SCALARS.has(tok.value) || !/^[A-Z]/.test(tok.value)) continue;
    const prev = items[i - 1]?.value;
    if (prev !== ":" && prev !== "[" && prev !== "|" && prev !== "implements" && prev !== "on" && items[i - 1]?.kind !== "name") continue;
    b.addRef(t.span(tok.start, tok.end), tok.value, "reference");
  }
}

/** Tolerant structural GraphQL extraction; it keeps declarations before malformed input. */
export function extractGraphql(b: Builder, t: TextContext): TextExtractResult {
  const scanned = tokens(t.source);
  const items = scanned.items;
  let depth = 0;
  for (let i = 0; i < items.length; i++) {
    const token = items[i]!;
    if (token.value === "{") { depth++; continue; }
    if (token.value === "}") { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0 || token.kind !== "name") continue;

    let keyword = token.value;
    if (keyword === "extend" && items[i + 1]?.kind === "name") {
      i++;
      keyword = items[i]!.value;
    }
    const declaration = DECLARATIONS.has(keyword);
    const operation = OPERATIONS.has(keyword);
    const fragment = keyword === "fragment";
    if (!declaration && !operation && !fragment) continue;
    const nameAt = nextName(items, i + 1);
    if (nameAt < 0) continue;
    let name = items[nameAt]!.value;
    if (operation && items[i + 1]?.value === "{") name = `<anonymous-${keyword}-${b.line(t.span(token.start, token.end))}>`;
    const open = blockOpen(items, nameAt + 1);
    const close = open >= 0 ? closeOf(items, open) : nameAt;
    const end = open >= 0 ? (items[close]?.end ?? t.source.length) : items[nameAt]!.end;
    const span = t.span(token.start, Math.max(token.end, end));
    const kind = operation ? "operation" : fragment ? "fragment" : keyword === "interface" ? "interface" : keyword === "enum" ? "enum" : "type";
    const idx = b.addSymbol({ node: span, anchor: span, name, kind, signature: collapse(t.source.slice(token.start, open >= 0 ? items[open]!.start : end)), exported: true });
    b.exports.push({ exported: name, local: name, line: b.line(span) });

    if (declaration && open >= 0 && ["type", "interface", "input"].includes(keyword)) {
      const starts = fieldStarts(items, open, close);
      for (let n = 0; n < starts.length; n++) {
        const at = starts[n]!;
        const fieldEnd = items[starts[n + 1] ?? close]!.start;
        const fieldSpan = t.span(items[at]!.start, Math.max(items[at]!.end, fieldEnd));
        b.addSymbol({ node: fieldSpan, anchor: fieldSpan, name: items[at]!.value, kind: "field", signature: collapse(t.source.slice(items[at]!.start, fieldEnd)), exported: true, parent: idx });
      }
    }
    if (open >= 0) addTypeRefs(b, t, items, nameAt + 1, close);
    i = close;
  }

  for (let i = 0; i < items.length - 1; i++) {
    if (items[i]!.kind === "spread" && items[i + 1]!.kind === "name" && items[i + 1]!.value !== "on") {
      const ref = items[i + 1]!;
      b.addRef(t.span(ref.start, ref.end), ref.value, "reference");
    }
  }
  for (const m of t.source.matchAll(/^\s*#import\s+(?:[^"']+\s+from\s+)?["']([^"']+)["']/gm)) {
    const span = t.span(m.index!, m.index! + m[0].length);
    b.addImport(span, { source: m[1]!, kind: "static", typeOnly: false, line: b.line(span), bindings: [] });
  }
  return { partial: scanned.partial };
}
