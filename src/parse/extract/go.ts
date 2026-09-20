import type { Node } from "@vscode/tree-sitter-wasm";
import { UNKNOWN_RECEIVER, type SymbolKind } from "../types.ts";
import { Builder, kids, fieldKids, cleanComment, commentsAbove, dottedName } from "./builder.ts";
import type { Handlers } from "./handlers.ts";

const PREDECLARED = new Set([
  "string", "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64", "uintptr",
  "float32", "float64", "complex64", "complex128", "bool", "byte", "rune", "error", "any", "comparable",
  "len", "cap", "append", "make", "new", "panic", "recover", "copy", "delete", "close", "print", "println",
  "min", "max", "clear", "complex", "real", "imag",
]);

const isExported = (name: string): boolean => /^\p{Lu}/u.test(name);
const doc = (b: Builder, n: Node): string => commentsAbove(b, n, () => true);

export function goModuleDoc(source: string, root: Node): string {
  const pkg = kids(root).find((c) => c.type === "package_clause");
  if (!pkg) return "";
  const picked: string[] = [];
  let row = pkg.startPosition.row;
  for (let p = pkg.previousSibling; p && p.type === "comment" && p.endPosition.row >= row - 1; p = p.previousSibling) {
    picked.unshift(source.slice(p.startIndex, p.endIndex));
    row = p.startPosition.row;
  }
  return cleanComment(picked.join("\n"));
}

const dotted = (b: Builder, n: Node | null): string | null => dottedName(b, n, "selector_expression", "operand", "field");

function callable(b: Builder, name: string, n: Node): string {
  const tp = n.childForFieldName("type_parameters");
  const params = n.childForFieldName("parameters");
  const result = n.childForFieldName("result");
  return `${name}${tp ? b.text(tp) : ""}${params ? b.text(params) : "()"}${result ? ` ${b.text(result)}` : ""}`;
}

function testKind(b: Builder, name: string): boolean {
  return b.path.endsWith("_test.go") && /^(Test|Benchmark|Fuzz|Example)(\P{Ll}|$)/u.test(name);
}

function receiverType(b: Builder, n: Node): string | null {
  const recv = n.childForFieldName("receiver");
  const decl = kids(recv).find((c) => c.type === "parameter_declaration");
  const type = decl?.childForFieldName("type");
  if (!type) return null;
  const m = /^\*?\s*([\p{L}_][\p{L}\p{N}_]*)/u.exec(b.text(type));
  return m ? m[1]! : null;
}

function atTop(n: Node): boolean {
  return n.parent?.type === "source_file";
}

function typeDecl(b: Builder, node: Node): void {
  b.enter(node);
  if (!atTop(node)) return;
  const specs = kids(node).filter((c) => c.type === "type_spec" || c.type === "type_alias");
  for (const spec of specs) {
    const nameNode = spec.childForFieldName("name");
    if (!nameNode) continue;
    const name = b.text(nameNode);
    const type = spec.childForFieldName("type");
    const kind: SymbolKind = type?.type === "struct_type" ? "struct" : type?.type === "interface_type" ? "interface" : "type";
    const tp = spec.childForFieldName("type_parameters");
    const shape = kind === "type" ? `${spec.type === "type_alias" ? "= " : ""}${type ? b.text(type) : ""}` : kind;
    const anchor = specs.length === 1 ? node : spec;
    b.addSymbol({ node: spec, anchor, name, kind, signature: `type ${name}${tp ? b.text(tp) : ""} ${shape}`, exported: isExported(name), doc: doc(b, anchor) });
  }
}

function valueDecl(b: Builder, node: Node, kind: "const" | "variable"): void {
  b.enter(node);
  if (!atTop(node)) return;
  const specs: Node[] = [];
  for (const c of kids(node)) {
    if (c.type === "const_spec" || c.type === "var_spec") specs.push(c);
    else if (c.type === "var_spec_list") specs.push(...kids(c).filter((x) => x.type === "var_spec"));
  }
  const keyword = kind === "const" ? "const" : "var";
  for (const spec of specs) {
    const names = fieldKids(spec, "name");
    for (const nm of names) {
      const name = b.text(nm);
      if (!isExported(name)) continue;
      const type = spec.childForFieldName("type");
      const anchor = specs.length === 1 && names.length === 1 ? node : spec;
      b.addSymbol({ node: spec, anchor, name, kind, signature: `${keyword} ${name}${type ? ` ${b.text(type)}` : ""}`, exported: true, doc: doc(b, anchor) });
    }
  }
}

function handleImport(b: Builder, node: Node): void {
  const specs: Node[] = [];
  for (const c of kids(node)) {
    if (c.type === "import_spec") specs.push(c);
    else if (c.type === "import_spec_list") specs.push(...kids(c).filter((x) => x.type === "import_spec"));
  }
  for (const spec of specs) {
    const path = spec.childForFieldName("path");
    if (!path) continue;
    const source = b.text(path).replace(/^["`]|["`]$/g, "");
    const alias = spec.childForFieldName("name");
    const segs = source.split("/");
    let last = segs[segs.length - 1] ?? source;
    if (/^v\d+$/.test(last) && segs.length > 1) last = segs[segs.length - 2]!;
    b.addImport(spec, { source, kind: "static", typeOnly: false, line: b.line(spec), bindings: [{ imported: "*", local: alias ? b.text(alias) : last.replace(/^go-/, "") }] });
  }
}

export const goHandlers: Handlers = {
  "def.function": (b, n) => {
    b.enter(n);
    if (!atTop(n)) return;
    const nameNode = n.childForFieldName("name");
    if (!nameNode) return;
    const name = b.text(nameNode);
    const idx = b.addSymbol({ node: n, anchor: n, name, kind: "function", signature: callable(b, name, n), exported: isExported(name), doc: doc(b, n) });
    if (testKind(b, name)) b.tests.push({ kind: "test", name, line: b.line(n), symbol: idx });
  },
  "def.method": (b, n) => {
    b.enter(n);
    const nameNode = n.childForFieldName("name");
    if (!nameNode || !atTop(n)) return;
    const name = b.text(nameNode);
    const recv = receiverType(b, n);
    b.addSymbol({
      node: n,
      anchor: n,
      name,
      kind: "method",
      signature: callable(b, name, n),
      exported: isExported(name),
      doc: doc(b, n),
      parent: 0,
      qualname: recv ? `${recv}.${name}` : name,
    });
  },
  "def.typedecl": (b, n) => typeDecl(b, n),
  "def.constdecl": (b, n) => valueDecl(b, n, "const"),
  "def.vardecl": (b, n) => valueDecl(b, n, "variable"),
  import: (b, n) => handleImport(b, n),
  call: (b, n) => {
    const fn = n.childForFieldName("function");
    if (!fn) return;
    if (fn.type === "identifier") {
      const name = b.text(fn);
      if (!PREDECLARED.has(name)) b.addRef(n, name, "call");
    } else if (fn.type === "selector_expression") {
      const field = fn.childForFieldName("field");
      // `pkg.New().Greet()`: an unnameable operand is still a receiver (docs/resolution-precision.md).
      if (field) b.addRef(n, b.text(field), "call", dotted(b, fn.childForFieldName("operand")) ?? UNKNOWN_RECEIVER);
    }
  },
  qtype: (b, n) => {
    const name = n.childForFieldName("name");
    const pkg = n.childForFieldName("package");
    if (!name) return;
    b.skip.add(name.id);
    b.addRef(n, b.text(name), "reference", pkg ? b.text(pkg) : null);
  },
  typeref: (b, n) => {
    if (b.skip.has(n.id)) return;
    const name = b.text(n);
    if (PREDECLARED.has(name)) return;
    const p = n.parent;
    if ((p?.type === "type_spec" || p?.type === "type_alias") && p.childForFieldName("name")?.id === n.id) return;
    b.addRef(n, name, "reference");
  },
  argref: (b, n) => {
    const name = b.text(n);
    if (name !== "_") b.addRef(n, name, "reference");
  },
  branch: (b, n) => b.branch(n),
};

export function goFinish(b: Builder): void {
  const byQual = new Map<string, number>();
  b.symbols.forEach((s, i) => {
    if (s.parent === 0 && s.kind !== "method" && !byQual.has(s.qualname)) byQual.set(s.qualname, i);
  });
  for (const s of b.symbols) {
    if (s.kind !== "method") continue;
    const dot = s.qualname.indexOf(".");
    if (dot > 0) s.parent = byQual.get(s.qualname.slice(0, dot)) ?? 0;
  }
  b.entry = /^package\s+main\b/m.test(b.source) && b.symbols.some((s) => s.kind === "function" && s.name === "main" && s.parent === 0);
}
