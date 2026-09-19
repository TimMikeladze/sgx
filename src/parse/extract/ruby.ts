import type { Node } from "@vscode/tree-sitter-wasm";
import { Builder } from "./builder.ts";
import { docAbove } from "./common.ts";
import type { Handlers } from "./handlers.ts";

const add = (kind: "namespace" | "class") => (b: Builder, n: Node) => {
  const nameNode = n.childForFieldName("name");
  if (!nameNode) return;
  const name = b.text(nameNode);
  b.addSymbol({ node: n, anchor: n, name, kind, signature: `${kind === "namespace" ? "module" : "class"} ${name}`, exported: true, doc: docAbove(b, n) });
};

export const rubyHandlers: Handlers = {
  "def.module": add("namespace"),
  "def.class": add("class"),
  "def.method": (b, n) => {
    const nameNode = n.childForFieldName("name");
    if (!nameNode) return;
    const name = b.text(nameNode);
    const params = n.childForFieldName("parameters");
    const idx = b.addSymbol({ node: n, anchor: n, name, kind: "method", signature: `${name}${params ? `(${b.text(params).replace(/^\(|\)$/g, "")})` : "()"}`, exported: true, doc: docAbove(b, n) });
    if (/^test_/.test(name)) b.tests.push({ kind: "test", name, line: b.line(n), symbol: idx });
  },
  call: (b, n) => {
    const method = n.childForFieldName("method");
    if (!method) return;
    const name = b.text(method);
    const receiver = n.childForFieldName("receiver");
    if (!receiver && (name === "require" || name === "require_relative")) {
      const arg = n.childForFieldName("arguments")?.namedChild(0);
      if (arg) {
        const source = b.text(arg).replace(/^['"]|['"]$/g, "");
        b.addImport(n, { source, kind: "require", typeOnly: false, line: b.line(n), bindings: [] });
      }
      return;
    }
    b.addRef(n, name, "call", receiver ? b.text(receiver) : null);
  },
  branch: (b, n) => b.branch(n),
};

export const rubyModuleDoc = (_source: string, _root: Node): string => "";
export function rubyFinish(b: Builder): void {
  b.entry = b.path.endsWith(".rb") && b.symbols.some((s) => s.name === "main");
}
