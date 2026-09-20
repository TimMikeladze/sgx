import { UNKNOWN_RECEIVER } from "../types.ts";
import type { Node } from "@vscode/tree-sitter-wasm";
import { Builder, cleanComment, commentsAbove, dottedName, kids } from "./builder.ts";
import type { Handlers } from "./handlers.ts";

const doc = (b: Builder, n: Node): string => commentsAbove(b, n, (s) => /^\s*\/\/\//.test(s) || /^\s*\/\*\*/.test(s));
const visible = (n: Node): boolean => kids(n).some((c) => c.type === "visibility_modifier");

function ancestor(node: Node, type: string): Node | null {
  for (let n = node.parent; n; n = n.parent) if (n.type === type) return n;
  return null;
}

function header(b: Builder, node: Node): string {
  const body = node.childForFieldName("body");
  const end = body?.startIndex ?? node.endIndex;
  return b.text(node).slice(0, end - node.startIndex).replace(/^\s*pub(?:\([^)]*\))?\s+/, "").replace(/\s+/g, " ").trim().replace(/[;{]\s*$/, "");
}

function implType(b: Builder, node: Node): string | null {
  const impl = ancestor(node, "impl_item");
  const type = impl?.childForFieldName("type");
  if (!type) return null;
  const raw = b.text(type).trim();
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw) ? raw : raw.replace(/^.*::/, "").replace(/<.*$/, "") || null;
}

function addNamed(b: Builder, node: Node, kind: "struct" | "enum" | "interface" | "type" | "const" | "namespace"): void {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return;
  const name = b.text(nameNode);
  const keyword = kind === "interface" ? "trait" : kind === "namespace" ? "mod" : kind;
  b.addSymbol({ node, anchor: node, name, kind, signature: `${keyword} ${header(b, node).replace(new RegExp(`^(?:${keyword}|type|const)\\s+`), "")}`, exported: visible(node), doc: doc(b, node) });
}

function functionSignature(b: Builder, node: Node, name: string): string {
  const params = node.childForFieldName("parameters");
  const ret = node.childForFieldName("return_type");
  const generics = node.childForFieldName("type_parameters");
  return `${name}${generics ? b.text(generics) : ""}${params ? b.text(params) : "()"}${ret ? ` -> ${b.text(ret)}` : ""}`;
}

function functionLike(b: Builder, node: Node, declarationOnly: boolean): void {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return;
  const name = b.text(nameNode);
  const owner = implType(b, node);
  const inTrait = ancestor(node, "trait_item");
  const kind = owner || inTrait ? "method" : "function";
  const idx = b.addSymbol({
    node,
    anchor: node,
    name,
    kind,
    signature: functionSignature(b, node, name),
    exported: owner ? visible(node) : inTrait ? true : visible(node),
    doc: doc(b, node),
    ...(owner ? { parent: 0, qualname: `${owner}.${name}` } : {}),
  });
  const attr = node.previousNamedSibling;
  if (!declarationOnly && attr?.type === "attribute_item" && /#\s*\[\s*(?:[\w:]+::)?test\b/.test(b.text(attr))) {
    b.tests.push({ kind: "test", name, line: b.line(node), symbol: idx });
  }
}

function handleUse(b: Builder, node: Node): void {
  const raw = b.text(node).replace(/^\s*use\s+/, "").replace(/;\s*$/, "").trim();
  const grouped = /^(.*?)::\{([\s\S]*)\}$/.exec(raw);
  let source: string;
  const bindings: { imported: string; local: string | null }[] = [];
  if (grouped) {
    source = grouped[1]!;
    for (const item of grouped[2]!.split(",").map((x) => x.trim()).filter(Boolean)) {
      const alias = /^(.*?)\s+as\s+([A-Za-z_][\w]*)$/.exec(item);
      const imported = (alias?.[1] ?? item).replace(/^.*::/, "");
      bindings.push({ imported, local: alias?.[2] ?? imported });
    }
  } else {
    const alias = /^(.*?)\s+as\s+([A-Za-z_][\w]*)$/.exec(raw);
    const path = alias?.[1] ?? raw;
    const parts = path.split("::");
    const imported = parts.pop() ?? "*";
    source = path;
    bindings.push({ imported, local: alias?.[2] ?? imported });
  }
  b.addImport(node, { source, kind: "static", typeOnly: false, line: b.line(node), bindings });
}

export function rustModuleDoc(source: string, root: Node): string {
  const lines: string[] = [];
  for (const child of kids(root)) {
    if (child.type !== "line_comment" || !/^\s*\/\/!/.test(source.slice(child.startIndex, child.endIndex))) break;
    lines.push(source.slice(child.startIndex, child.endIndex).replace(/^\s*\/\/!\s?/, "/// "));
  }
  return cleanComment(lines.join("\n"));
}

export const rustHandlers: Handlers = {
  "def.mod": (b, n) => {
    const name = n.childForFieldName("name");
    if (name && !n.childForFieldName("body")) {
      const local = b.text(name);
      b.addImport(n, { source: local, kind: "static", typeOnly: false, line: b.line(n), bindings: [{ imported: "*", local }] });
    }
    addNamed(b, n, "namespace");
  },
  "def.function": (b, n) => functionLike(b, n, false),
  "def.signature": (b, n) => functionLike(b, n, true),
  "def.struct": (b, n) => addNamed(b, n, "struct"),
  "def.enum": (b, n) => addNamed(b, n, "enum"),
  "def.trait": (b, n) => addNamed(b, n, "interface"),
  "def.type": (b, n) => addNamed(b, n, "type"),
  "def.const": (b, n) => addNamed(b, n, "const"),
  import: (b, n) => handleUse(b, n),
  call: (b, n) => {
    const fn = n.childForFieldName("function");
    if (!fn) return;
    if (fn.type === "identifier") b.addRef(n, b.text(fn), "call");
    else if (fn.type === "field_expression") {
      const field = fn.childForFieldName("field");
      // A receiver we cannot name is still a receiver (docs/resolution-precision.md).
      if (field) b.addRef(n, b.text(field), "call", dottedName(b, fn.childForFieldName("value"), "field_expression", "value", "field") ?? UNKNOWN_RECEIVER);
    } else {
      const raw = b.text(fn);
      const i = raw.lastIndexOf("::");
      if (i > 0) b.addRef(n, raw.slice(i + 2), "call", raw.slice(0, i));
    }
  },
  branch: (b, n) => b.branch(n),
};

export function rustFinish(b: Builder): void {
  const byName = new Map<string, number>();
  b.symbols.forEach((s, i) => { if (s.parent === 0 && s.kind !== "method") byName.set(s.name, i); });
  for (const s of b.symbols) if (s.kind === "method" && s.parent === 0) s.parent = byName.get(s.qualname.split(".")[0]!) ?? 0;
  b.entry = b.path.endsWith("main.rs") && b.symbols.some((s) => s.kind === "function" && s.name === "main" && s.parent === 0);
}
