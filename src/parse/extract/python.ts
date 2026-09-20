import type { Node } from "@vscode/tree-sitter-wasm";
import { UNKNOWN_RECEIVER, type ImportBinding } from "../types.ts";
import { Builder, kids, fieldKids, dottedName } from "./builder.ts";
import type { Handlers } from "./handlers.ts";

const BUILTIN_TYPES = new Set([
  "str", "int", "float", "bool", "bytes", "list", "dict", "set", "tuple", "Any", "Optional", "Union",
  "List", "Dict", "Set", "Tuple", "Callable", "Type", "Iterable", "Iterator", "object", "None",
]);

/** Dedent and trim a docstring the way `inspect.cleandoc` does. */
function cleanDoc(s: string): string {
  const lines = s.replace(/\r/g, "").split("\n");
  let indent = Infinity;
  for (const l of lines.slice(1)) {
    if (l.trim() === "") continue;
    indent = Math.min(indent, l.length - l.trimStart().length);
  }
  const out = lines.map((l, i) => (i === 0 ? l.trim() : indent === Infinity ? l.trim() : l.slice(Math.min(indent, l.length - l.trimStart().length)).trimEnd()));
  while (out.length && out[0] === "") out.shift();
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

function stringBody(source: string, node: Node): string {
  const raw = source.slice(node.startIndex, node.endIndex);
  const m = /^[a-zA-Z]*("""|'''|"|')([\s\S]*)$/.exec(raw);
  if (!m) return "";
  const q = m[1]!;
  const rest = m[2]!;
  return cleanDoc(rest.endsWith(q) ? rest.slice(0, rest.length - q.length) : rest);
}

/** The docstring of a module or of a definition's `body` block. */
function docstring(source: string, container: Node | null): string {
  const first = kids(container).find((c) => c.type !== "comment");
  if (!first || first.type !== "expression_statement") return "";
  const s = first.firstChild;
  return s && s.type === "string" ? stringBody(source, s) : "";
}

export const pythonModuleDoc = (source: string, root: Node): string => docstring(source, root);

const dotted = (b: Builder, n: Node | null): string | null => dottedName(b, n, "attribute", "object", "attribute");

function inScope(node: Node): boolean {
  let p = node.parent;
  if (p?.type === "decorated_definition") p = p.parent;
  if (!p) return false;
  if (p.type === "module") return true;
  if (p.type === "block" && p.parent?.type === "class_definition") return inScope(p.parent);
  return false;
}

const isPublic = (name: string): boolean => !name.startsWith("_") || (name.startsWith("__") && name.endsWith("__"));

function definition(b: Builder, node: Node, kind: "function" | "class"): void {
  b.enter(node);
  if (!inScope(node)) return;
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return;
  const name = b.text(nameNode);
  const parentIdx = b.current;
  const parent = b.symbols[parentIdx]!;
  const inClass = parent.kind === "class";
  const anchor = node.parent?.type === "decorated_definition" ? node.parent : node;
  const exported = isPublic(name) && (parentIdx === 0 || (inClass && parent.exported));
  const body = node.childForFieldName("body");
  let signature: string;
  if (kind === "function") {
    const ret = node.childForFieldName("return_type");
    const tp = node.childForFieldName("type_parameters");
    const params = node.childForFieldName("parameters");
    signature = `${name}${tp ? b.text(tp) : ""}${params ? b.text(params) : "()"}${ret ? ` -> ${b.text(ret)}` : ""}`;
  } else {
    const supers = node.childForFieldName("superclasses");
    signature = `class ${name}${supers ? b.text(supers) : ""}`;
  }
  const idx = b.addSymbol({
    node,
    anchor,
    name,
    kind: kind === "class" ? "class" : inClass ? "method" : "function",
    signature,
    exported,
    doc: docstring(b.source, body),
  });
  if (kind === "class") {
    if (/^Test/.test(name)) b.tests.push({ kind: "suite", name, line: b.line(node), symbol: idx });
    for (const c of kids(node.childForFieldName("superclasses")) ?? []) {
      if (c.type === "identifier") {
        b.skip.add(c.id);
        b.addRef(c, b.text(c), "extends");
      } else if (c.type === "attribute") {
        const attr = c.childForFieldName("attribute");
        if (attr) {
          b.skip.add(attr.id);
          b.addRef(c, b.text(attr), "extends", dotted(b, c.childForFieldName("object")) ?? UNKNOWN_RECEIVER);
        }
      }
    }
  } else if (/^test(_|$)/.test(name) && (parentIdx === 0 || (inClass && /^Test/.test(parent.name)))) {
    b.tests.push({ kind: "test", name: parentIdx === 0 ? name : `${parent.name}.${name}`, line: b.line(node), symbol: idx });
  }
}

function dottedText(b: Builder, n: Node): string {
  return b.text(n).replace(/\s+/g, "");
}

function handleImport(b: Builder, node: Node): void {
  const line = b.line(node);
  if (node.type === "import_statement") {
    for (const n of fieldKids(node, "name")) {
      const dotName = n.type === "aliased_import" ? n.childForFieldName("name") : n;
      const alias = n.type === "aliased_import" ? n.childForFieldName("alias") : null;
      if (!dotName) continue;
      const source = dottedText(b, dotName);
      b.addImport(node, { source, kind: "static", typeOnly: false, line, bindings: [{ imported: "*", local: alias ? b.text(alias) : source.split(".")[0]! }] });
    }
    return;
  }
  const mod = node.childForFieldName("module_name");
  if (!mod) return;
  const bindings: ImportBinding[] = [];
  for (const c of kids(node)) {
    if (c.id === mod.id) continue;
    if (c.type === "wildcard_import") bindings.push({ imported: "*", local: null });
  }
  for (const n of fieldKids(node, "name")) {
    if (n.type === "aliased_import") {
      const nm = n.childForFieldName("name");
      const alias = n.childForFieldName("alias");
      if (nm) bindings.push({ imported: dottedText(b, nm), local: alias ? b.text(alias) : dottedText(b, nm) });
    } else bindings.push({ imported: dottedText(b, n), local: dottedText(b, n) });
  }
  b.addImport(node, { source: dottedText(b, mod), kind: "static", typeOnly: false, line, bindings });
}

/** `def f(b: Builder)` binds `b` to `Builder` for the resolver (docs/resolution-precision.md). */
function bindParameters(b: Builder, fn: Node): void {
  const params = fn.childForFieldName("parameters");
  if (!params) return;
  for (const p of kids(params)) {
    if (p.type !== "typed_parameter" && p.type !== "typed_default_parameter") continue;
    const type = p.childForFieldName("type");
    const name = p.type === "typed_default_parameter" ? p.childForFieldName("name") : kids(p).find((c) => c.type === "identifier");
    if (name && type) b.addLocal(fn, b.text(name), b.text(type));
  }
}

export const pythonHandlers: Handlers = {
  "def.function": (b, n) => {
    definition(b, n, "function");
    bindParameters(b, n);
  },
  "def.class": (b, n) => definition(b, n, "class"),
  "def.var": (b, n) => {
    b.enter(n);
    const left = n.childForFieldName("left");
    const stmt = n.parent;
    if (!left || !stmt) return;
    const name = b.text(left);
    if (!/^_*[A-Z][A-Z0-9_]*$/.test(name) || (name.startsWith("__") && name.endsWith("__"))) return;
    const type = n.childForFieldName("type");
    if (type) b.addLocal(n, name, b.text(type));
    b.addSymbol({ node: n, anchor: stmt, name, kind: "const", signature: `${name}${type ? `: ${b.text(type)}` : ""}`, exported: isPublic(name) });
  },
  import: (b, n) => handleImport(b, n),
  call: (b, n) => {
    const fn = n.childForFieldName("function");
    if (!fn) return;
    if (fn.type === "identifier") b.addRef(n, b.text(fn), "call");
    else if (fn.type === "attribute") {
      const attr = fn.childForFieldName("attribute");
      // A receiver we cannot name is still a receiver: `make_person(n).greet()` is a method call,
      // not a bare call to a module-level `greet` (docs/resolution-precision.md).
      if (attr) b.addRef(n, b.text(attr), "call", dotted(b, fn.childForFieldName("object")) ?? UNKNOWN_RECEIVER);
    }
  },
  argref: (b, n) => {
    if (b.skip.has(n.id)) return;
    const name = b.text(n);
    if (name !== "self" && name !== "cls") b.addRef(n, name, "reference");
  },
  typeref: (b, n) => {
    const name = b.text(n);
    if (!BUILTIN_TYPES.has(name)) b.addRef(n, name, "reference");
  },
  branch: (b, n) => b.branch(n),
};

export function pythonFinish(b: Builder): void {
  b.entry = /__name__\s*==\s*["']__main__["']/.test(b.source);
}
