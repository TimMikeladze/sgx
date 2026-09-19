import { Builder } from "./builder.ts";
import { normalizeRoute } from "../../flavors/routes.ts";
import { isLocalResource, TextContext, type TextExtractResult } from "./text.ts";

interface Tag { tag: string; start: number; openEnd: number; end: number; attrs: string; closing: boolean; self: boolean }

export function extractHtml(b: Builder, t: TextContext): TextExtractResult {
  const tags: Tag[] = [];
  const stack: Tag[] = [];
  for (const m of t.source.matchAll(/<\s*(\/?)\s*([A-Za-z][\w:-]*)([^>]*?)\s*(\/?)>/g)) {
    const closing = m[1] === "/";
    const tag: Tag = { tag: m[2]!.toLowerCase(), start: m.index!, openEnd: m.index! + m[0].length, end: m.index! + m[0].length, attrs: m[3]!, closing, self: m[4] === "/" };
    tags.push(tag);
    if (closing) {
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i]!.tag === tag.tag) { stack[i]!.end = tag.end; stack.splice(i); break; }
    } else if (!tag.self && !/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(tag.tag)) stack.push(tag);
  }
  for (const tag of tags.filter((x) => !x.closing)) {
    const attrs = new Map<string, string>();
    for (const m of tag.attrs.matchAll(/([:@\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) attrs.set(m[1]!.toLowerCase(), m[2] ?? m[3] ?? m[4] ?? "");
    const id = attrs.get("id");
    const custom = tag.tag.includes("-");
    const span = t.span(tag.start, tag.end);
    if (id || custom) {
      const name = id ? `#${id}` : tag.tag;
      b.addSymbol({ node: span, anchor: span, name, kind: "element", signature: `<${tag.tag}${id ? ` id="${id}"` : ""}>`, exported: true });
    }
    const resource = tag.tag === "script" || tag.tag === "img" || tag.tag === "source"
      ? attrs.get("src")
      : tag.tag === "link" || tag.tag === "a"
        ? attrs.get("href")
        : tag.tag === "form"
          ? attrs.get("action")
          : undefined;
    if (resource && isLocalResource(resource)) b.addImport(span, { source: resource, kind: "static", typeOnly: false, line: b.line(span), bindings: [] });
    for (const [key, value] of attrs) {
      const method = /^hx-(get|post|put|patch|delete)$/.exec(key)?.[1];
      if (method && value) b.addRef(span, normalizeRoute(method, value).key, "reference");
      else if (key === "hx-target" && value) b.addRef(span, value, "reference");
    }
  }
  return { partial: stack.length > 0 };
}
