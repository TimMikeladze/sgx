import { Builder } from "./builder.ts";
import { TextContext, type TextExtractResult } from "./text.ts";

interface Word { value: string; start: number; end: number }

/** Lua words outside short/long strings and comments, with source offsets. */
function words(source: string): Word[] {
  const out: Word[] = [];
  for (let i = 0; i < source.length;) {
    if (source.startsWith("--[[", i)) {
      const end = source.indexOf("]]", i + 4);
      i = end < 0 ? source.length : end + 2;
    } else if (source.startsWith("--", i)) {
      const end = source.indexOf("\n", i + 2);
      i = end < 0 ? source.length : end + 1;
    } else if (source.startsWith("[[", i)) {
      const end = source.indexOf("]]", i + 2);
      i = end < 0 ? source.length : end + 2;
    } else if (source[i] === '"' || source[i] === "'") {
      const quote = source[i++]!;
      while (i < source.length) {
        if (source[i] === "\\") i += 2;
        else if (source[i++] === quote) break;
      }
    } else {
      const m = /^[A-Za-z_]\w*/.exec(source.slice(i));
      if (m) {
        out.push({ value: m[0], start: i, end: i + m[0].length });
        i += m[0].length;
      } else i++;
    }
  }
  return out;
}

function functionEnd(tokens: Word[], start: number, sourceLength: number): number {
  const first = tokens.findIndex((t) => t.start >= start && t.value === "function");
  if (first < 0) return sourceLength;
  let depth = 0, pendingDo = 0;
  for (let i = first; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.value === "function" || token.value === "if" || token.value === "repeat") depth++;
    else if (token.value === "for" || token.value === "while") { depth++; pendingDo++; }
    else if (token.value === "do") {
      if (pendingDo > 0) pendingDo--;
      else depth++;
    } else if (token.value === "end" || token.value === "until") {
      depth--;
      if (depth === 0) return token.end;
    }
  }
  return sourceLength;
}

export function extractLua(b: Builder, t: TextContext): TextExtractResult {
  const tokens = words(t.source);
  const functions: { start: number; bodyStart: number; end: number; name: string; signature: string; local: boolean; dotted: boolean }[] = [];
  const imports: { span: ReturnType<TextContext["span"]>; source: string; row: number }[] = [];
  for (let row = 0; row < t.lines.length; row++) {
    const line = t.lines[row]!;
    for (const m of line.matchAll(/\brequire\s*\(?\s*["']([^"']+)["']\s*\)?/g)) {
      const span = t.lineSpan(row, m.index!, m.index! + m[0].length);
      imports.push({ span, source: m[1]!, row });
    }
    const fn = /^\s*(?:local\s+)?function\s+([\w.:]+)\s*(\([^)]*\))/.exec(line);
    if (!fn) continue;
    const raw = fn[1]!;
    const parts = raw.split(/[.:]/);
    const name = parts.pop()!;
    const start = t.offsets[row]! + fn.index;
    const bodyStart = t.offsets[row]! + fn.index + fn[0].length;
    functions.push({ start, bodyStart, end: functionEnd(tokens, start, t.source.length), name, signature: `${name}${fn[2]}`, local: /^\s*local\b/.test(line), dotted: parts.length > 0 });
  }

  for (const fn of functions) {
    const node = t.span(fn.start, fn.end);
    const raw = /^\s*(?:local\s+)?function\s+([\w.:]+)/.exec(t.source.slice(fn.start, fn.bodyStart))?.[1] ?? fn.name;
    b.addSymbol({ node, anchor: node, name: fn.name, kind: "function", signature: fn.signature, exported: !fn.local, ...(fn.dotted ? { parent: 0, qualname: raw.replace(/:/g, ".") } : {}) });
  }
  for (const imp of imports) b.addImport(imp.span, { source: imp.source, kind: "require", typeOnly: false, line: imp.row + 1, bindings: [] });
  for (const fn of functions) {
    const body = t.source.slice(fn.bodyStart, fn.end);
    for (const call of body.matchAll(/\b([A-Za-z_]\w*(?:[.:][A-Za-z_]\w*)*)\s*\(/g)) {
      if (/^(?:if|for|while|function|require)$/.test(call[1]!)) continue;
      if (/\bfunction\s+$/.test(body.slice(Math.max(0, call.index! - 20), call.index!))) continue;
      const p = call[1]!.split(/[.:]/), called = p.pop()!;
      const span = t.span(fn.bodyStart + call.index!, fn.bodyStart + call.index! + call[0].length);
      b.addRef(span, called, "call", p.length ? p.join(".") : null);
    }
  }
  return { partial: functions.some((f) => f.end === t.source.length && !/\bend\s*$/.test(t.source.slice(f.start))) };
}
