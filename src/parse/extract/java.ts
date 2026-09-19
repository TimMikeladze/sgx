import type { Node } from "@vscode/tree-sitter-wasm";
import { Builder, kids } from "./builder.ts";
import { docAbove, publicByText } from "./common.ts";
import type { Handlers } from "./handlers.ts";

const add = (kind: "class" | "interface" | "enum") => (b: Builder, n: Node) => {
  const nameNode = n.childForFieldName("name");
  if (!nameNode) return;
  const name = b.text(nameNode);
  const shown = n.type === "record_declaration" ? "record" : kind;
  b.addSymbol({ node: n, anchor: n, name, kind, signature: `${shown} ${name}`, exported: publicByText(b, n), doc: docAbove(b, n) });
};

function method(b: Builder, n: Node): void {
  const nameNode = n.childForFieldName("name");
  if (!nameNode) return;
  const name = b.text(nameNode);
  const params = n.childForFieldName("parameters");
  const type = n.childForFieldName("type");
  const idx = b.addSymbol({ node: n, anchor: n, name, kind: "method", signature: `${name}${params ? b.text(params) : "()"}${type ? `: ${b.text(type)}` : ""}`, exported: publicByText(b, n), doc: docAbove(b, n) });
  if (/@(?:org\.junit\.)?(?:Test|ParameterizedTest)\b/.test(b.text(n).slice(0, 200))) b.tests.push({ kind: "test", name, line: b.line(n), symbol: idx });
}

export const javaHandlers: Handlers = {
  "def.class": add("class"),
  "def.record": add("class"),
  "def.interface": add("interface"),
  "def.enum": add("enum"),
  "def.method": (b, n) => method(b, n),
  "def.constructor": (b, n) => method(b, n),
  import: (b, n) => {
    const path = kids(n).find((x) => x.type === "scoped_identifier" || x.type === "identifier");
    if (!path) return;
    const source = b.text(path);
    const imported = source.split(".").pop() ?? source;
    b.addImport(n, { source, kind: "static", typeOnly: false, line: b.line(n), bindings: [{ imported, local: imported }] });
  },
  call: (b, n) => {
    const name = n.childForFieldName("name");
    if (!name) return;
    const obj = n.childForFieldName("object");
    b.addRef(n, b.text(name), "call", obj ? b.text(obj).replace(/\s+/g, "") : null);
  },
  construct: (b, n) => {
    const type = n.childForFieldName("type");
    if (type) b.addRef(n, b.text(type), "call");
  },
  branch: (b, n) => b.branch(n),
};

export const javaModuleDoc = (_source: string, _root: Node): string => "";
export function javaFinish(b: Builder): void {
  b.entry = b.symbols.some((s) => s.kind === "method" && s.name === "main" && /String\s*\[\s*\]/.test(s.signature));
}
