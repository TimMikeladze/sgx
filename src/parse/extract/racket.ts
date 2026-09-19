import { Builder } from "./builder.ts";
import { TextContext, type TextExtractResult } from "./text.ts";

function forms(source: string): { complete: { start: number; end: number; text: string }[]; partial: boolean } {
  const out: { start: number; end: number; text: string }[] = [];
  const stack: string[] = [];
  let start = -1, quoted = false, escaped = false, comment = false, partial = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (comment) { if (c === "\n") comment = false; continue; }
    if (quoted) {
      if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === '"') quoted = false;
      continue;
    }
    if (c === ";") comment = true;
    else if (c === '"') quoted = true;
    else if (c === "(" || c === "[" || c === "{") {
      if (stack.length === 0) start = i;
      stack.push(c === "(" ? ")" : c === "[" ? "]" : "}");
    } else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== c) partial = true;
      else if (stack.length === 0 && start >= 0) out.push({ start, end: i + 1, text: source.slice(start, i + 1) });
    }
  }
  return { complete: out, partial: partial || stack.length !== 0 || quoted };
}

export function extractRacket(b: Builder, t: TextContext): TextExtractResult {
  const scanned = forms(t.source);
  const top = scanned.complete;
  const provided = new Set(top.flatMap((f) => /^\(provide\s+([^)]+)\)/s.exec(f.text)?.[1]?.split(/\s+/).filter((x) => /^[-+*/!?\w]+$/.test(x)) ?? []));
  for (const f of top) {
    const span = t.span(f.start, f.end);
    const req = /^\(require\s+"([^"]+)"/.exec(f.text);
    if (req) {
      b.addImport(span, { source: req[1]!, kind: "static", typeOnly: false, line: b.line(span), bindings: [] });
      continue;
    }
    const struct = /^\(struct\s+([^\s()]+)/.exec(f.text);
    if (struct) {
      b.addSymbol({ node: span, anchor: span, name: struct[1]!, kind: "struct", signature: `struct ${struct[1]}`, exported: provided.has(struct[1]!) });
      continue;
    }
    const def = /^\(define\s+\(([^\s()]+)([^)]*)\)/.exec(f.text);
    if (!def) continue;
    const name = def[1]!;
    b.addSymbol({ node: span, anchor: span, name, kind: "function", signature: `${name}(${def[2]!.trim().replace(/\s+/g, ", ")})`, exported: provided.has(name) });
    const bodyOffset = def.index + def[0].length;
    for (const call of f.text.slice(bodyOffset).matchAll(/\(([A-Za-z_][\w+*/!?-]*)\b/g)) {
      if (/^(?:if|cond|let|lambda|define|begin)$/.test(call[1]!)) continue;
      const start = f.start + bodyOffset + call.index!;
      b.addRef(t.span(start, start + call[0].length), call[1]!, "call");
    }
  }
  return { partial: scanned.partial };
}
