import type { Node } from "@vscode/tree-sitter-wasm";
import { Builder, cleanComment, commentsAbove, kids, unquote } from "./builder.ts";
import type { Handlers } from "./handlers.ts";

export const cssHandlers: Handlers = {
  rule: (b, n) => {
    const selectors = kids(n).find((x) => x.type === "selectors");
    if (!selectors) return;
    const name = b.text(selectors).replace(/\s+/g, " ").trim();
    b.addSymbol({ node: n, anchor: n, name, kind: "selector", signature: name, exported: true, doc: commentsAbove(b, n, () => true) });
  },
  declaration: (b, n) => {
    const property = kids(n).find((x) => x.type === "property_name");
    if (!property) return;
    const name = b.text(property).trim();
    if (!name.startsWith("--")) return;
    b.addSymbol({ node: n, anchor: n, name, kind: "property", signature: name, exported: true });
  },
  keyframes: (b, n) => {
    const nameNode = kids(n).find((x) => x.type === "keyframes_name");
    if (!nameNode) return;
    const name = b.text(nameNode).trim();
    b.addSymbol({ node: n, anchor: n, name: `@keyframes ${name}`, kind: "selector", signature: `@keyframes ${name}`, exported: true, doc: commentsAbove(b, n, () => true) });
  },
  import: (b, n) => {
    const value = kids(n).find((x) => x.type === "string_value" || x.type === "call_expression");
    if (!value) return;
    const source = unquote(b.text(value)).replace(/^url\(\s*|\s*\)$/g, "").replace(/^['"]|['"]$/g, "");
    b.addImport(n, { source, kind: "static", typeOnly: false, line: b.line(n), bindings: [] });
  },
  call: (b, n) => {
    const fn = kids(n).find((x) => x.type === "function_name");
    if (!fn || b.text(fn) !== "var") return;
    const match = /--[\w-]+/.exec(b.text(n));
    if (match) b.addRef(n, match[0], "reference");
  },
};

export function cssModuleDoc(source: string, root: Node): string {
  const first = root.namedChild(0);
  return first?.type === "comment" ? cleanComment(source.slice(first.startIndex, first.endIndex)) : "";
}

export function cssFinish(_b: Builder): void {}
