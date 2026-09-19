import type { Node } from "@vscode/tree-sitter-wasm";
import { Builder, kids } from "./builder.ts";
import { docAbove, memberParts, publicByText } from "./common.ts";
import type { Handlers } from "./handlers.ts";

const add = (kind: "namespace" | "class" | "interface" | "enum") => (b: Builder, n: Node) => {
  const nameNode = n.childForFieldName("name");
  if (!nameNode) return;
  const name = b.text(nameNode);
  b.addSymbol({ node: n, anchor: n, name, kind, signature: `${kind} ${name}`, exported: publicByText(b, n, true), doc: docAbove(b, n) });
};

function fn(b: Builder, n: Node, method: boolean): void {
  const nameNode = n.childForFieldName("name");
  if (!nameNode) return;
  const name = b.text(nameNode);
  const params = n.childForFieldName("parameters");
  const ret = n.childForFieldName("return_type");
  b.addSymbol({ node: n, anchor: n, name, kind: method ? "method" : "function", signature: `${name}${params ? b.text(params) : "()"}${ret ? `: ${b.text(ret)}` : ""}`, exported: publicByText(b, n, true), doc: docAbove(b, n) });
}

export const phpHandlers: Handlers = {
  "def.namespace": add("namespace"),
  "def.class": add("class"),
  "def.interface": add("interface"),
  "def.trait": add("interface"),
  "def.enum": add("enum"),
  "def.function": (b, n) => fn(b, n, false),
  "def.method": (b, n) => fn(b, n, true),
  import: (b, n) => {
    for (const clause of kids(n).filter((x) => x.type === "namespace_use_clause")) {
      const source = b.text(clause).replace(/^function\s+|^const\s+/, "").replace(/\s+as\s+.*$/, "").trim();
      const alias = /\s+as\s+(\w+)\s*$/.exec(b.text(clause))?.[1];
      const imported = source.split("\\").pop() ?? source;
      b.addImport(clause, { source, kind: "static", typeOnly: false, line: b.line(clause), bindings: [{ imported, local: alias ?? imported }] });
    }
  },
  call: (b, n) => {
    const fnNode = n.childForFieldName("function") ?? n.childForFieldName("name");
    if (!fnNode) return;
    const scope = n.childForFieldName("scope") ?? n.childForFieldName("object");
    const { name, member } = memberParts(scope ? `${b.text(scope)}::${b.text(fnNode)}` : b.text(fnNode));
    b.addRef(n, name, "call", member);
  },
  branch: (b, n) => b.branch(n),
};

export const phpModuleDoc = (_source: string, _root: Node): string => "";
export function phpFinish(b: Builder): void {
  b.entry = false;
}
