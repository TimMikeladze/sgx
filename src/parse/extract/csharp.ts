import type { Node } from "@vscode/tree-sitter-wasm";
import { Builder, kids } from "./builder.ts";
import { declarationHead, docAbove, memberParts, publicByText } from "./common.ts";
import type { Handlers } from "./handlers.ts";

const add = (kind: "namespace" | "class" | "struct" | "interface" | "enum") => (b: Builder, n: Node) => {
  const nameNode = n.childForFieldName("name");
  if (!nameNode) return;
  const name = b.text(nameNode);
  const shown = kind === "class" && n.type === "record_declaration" ? "record" : kind;
  b.addSymbol({ node: n, anchor: n, name, kind, signature: `${shown} ${name}`, exported: publicByText(b, n), doc: docAbove(b, n) });
};

function method(b: Builder, n: Node, constructor = false): void {
  const nameNode = n.childForFieldName("name");
  if (!nameNode) return;
  const name = b.text(nameNode);
  const params = n.childForFieldName("parameters");
  const returns = n.childForFieldName("returns");
  b.addSymbol({ node: n, anchor: n, name, kind: "method", signature: `${name}${params ? b.text(params) : "()"}${!constructor && returns ? `: ${b.text(returns)}` : ""}`, exported: publicByText(b, n), doc: docAbove(b, n) });
}

export const csharpHandlers: Handlers = {
  "def.namespace": add("namespace"),
  "def.class": add("class"),
  "def.record": add("class"),
  "def.struct": add("struct"),
  "def.interface": add("interface"),
  "def.enum": add("enum"),
  "def.method": (b, n) => method(b, n),
  "def.constructor": (b, n) => method(b, n, true),
  import: (b, n) => {
    const name = kids(n).find((x) => x.type === "qualified_name" || x.type === "identifier");
    if (!name) return;
    const source = b.text(name);
    const local = source.split(".").pop() ?? source;
    b.addImport(n, { source, kind: "static", typeOnly: false, line: b.line(n), bindings: [{ imported: "*", local }] });
  },
  call: (b, n) => {
    const fn = n.childForFieldName("function");
    if (!fn) return;
    const { name, member } = memberParts(b.text(fn));
    b.addRef(n, name, "call", member);
  },
  branch: (b, n) => b.branch(n),
};

export const csharpModuleDoc = (_source: string, _root: Node): string => "";
export function csharpFinish(b: Builder): void {
  b.entry = b.symbols.some((s) => s.kind === "method" && s.name === "Main");
  for (const t of b.symbols) if (t.kind === "method" && /(?:^|\.)Test\w*$/.test(t.qualname)) b.tests.push({ kind: "test", name: t.name, line: t.startLine, symbol: b.symbols.indexOf(t) });
}
