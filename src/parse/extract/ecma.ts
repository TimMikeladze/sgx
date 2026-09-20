import type { Node } from "@vscode/tree-sitter-wasm";
import { UNKNOWN_RECEIVER, type ImportBinding, type SymbolKind } from "../types.ts";
import { Builder, kids, fieldKids, cleanComment, collapse, commentsAbove, dottedName, unquote } from "./builder.ts";
import type { Handlers } from "./handlers.ts";

const FN_VALUE = new Set(["arrow_function", "function_expression", "function", "generator_function"]);
const SUITE_FNS = new Set(["describe", "suite", "context"]);
const TEST_FNS = new Set(["it", "test", "specify"]);
const TEST_MODIFIERS = new Set(["only", "skip", "todo", "concurrent", "failing", "serial"]);
const BUILTIN_TYPES = new Set([
  "Promise", "Array", "Record", "Map", "Set", "Partial", "Required", "Readonly", "Pick", "Omit",
  "ReadonlyArray", "Date", "Error", "RegExp", "Function", "Object", "Awaited", "ReturnType",
  "Parameters", "Exclude", "Extract", "NonNullable", "WeakMap", "WeakSet", "Uint8Array",
]);

const isJsDoc = (t: string): boolean => t.startsWith("/**");

function docBefore(b: Builder, anchor: Node): string {
  return commentsAbove(b, anchor, isJsDoc);
}

/** Climb `export` / `declare` wrappers; the outermost node carries the range and doc. */
function outer(node: Node): { anchor: Node; exportNode: Node | null } {
  let anchor = node;
  let exportNode: Node | null = null;
  for (let p = node.parent; p && (p.type === "export_statement" || p.type === "ambient_declaration"); p = p.parent) {
    anchor = p;
    if (p.type === "export_statement") exportNode = p;
  }
  return { anchor, exportNode };
}

/** True for declarations at module or namespace level and members of such classes. */
function inScope(node: Node): boolean {
  let p = node.parent;
  while (p) {
    switch (p.type) {
      case "program":
        return true;
      case "export_statement":
      case "ambient_declaration":
      case "lexical_declaration":
      case "variable_declaration":
      case "internal_module":
      case "module":
        p = p.parent;
        break;
      case "class_body":
        return p.parent ? inScope(p.parent) : false;
      case "statement_block":
        if (p.parent?.type === "internal_module" || p.parent?.type === "module") {
          p = p.parent;
          break;
        }
        return false;
      default:
        return false;
    }
  }
  return false;
}

function callableSig(b: Builder, name: string, fn: Node): string {
  const parts = [name];
  for (const f of ["type_parameters", "parameters", "parameter", "return_type"]) {
    const n = fn.childForFieldName(f);
    if (!n) continue;
    const t = b.text(n);
    parts.push(f === "parameter" ? `(${t})` : t);
  }
  return collapse(parts.join(""));
}

/** Text from the declaration keyword (skipping decorators) to the start of `body`. */
function headerSig(b: Builder, node: Node): string {
  const body = node.childForFieldName("body");
  let start: Node | null = null;
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.type !== "decorator") {
      start = c;
      break;
    }
  }
  const from = start ? start.startIndex : node.startIndex;
  const to = body ? body.startIndex : node.endIndex;
  return b.source.slice(from, Math.max(from, to));
}

function memberExported(b: Builder, node: Node, parent: number): boolean {
  if (!b.symbols[parent]!.exported) return false;
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.type === "accessibility_modifier") {
      const t = b.text(c);
      if (t === "private" || t === "protected") return false;
    }
    if (c.type === "private_property_identifier") return false;
  }
  return true;
}

function nameOf(b: Builder, node: Node): string | null {
  const n = node.childForFieldName("name") ?? node.childForFieldName("property");
  return n ? b.text(n) : null;
}

/** Name and receiver of a callee or heritage expression. */
function target(b: Builder, node: Node | null): { name: string; memberOf: string | null; leaf: Node } | null {
  if (!node) return null;
  switch (node.type) {
    case "identifier":
    case "type_identifier":
      return { name: b.text(node), memberOf: null, leaf: node };
    case "member_expression": {
      const prop = node.childForFieldName("property");
      if (!prop) return null;
      // A receiver we cannot name (a call result, a non-null assertion, a parenthesised expression)
      // is still a receiver: `f().pop()` must not look like a bare call to a local `pop`.
      const object = dottedName(b, node.childForFieldName("object"), "member_expression", "object", "property");
      return { name: b.text(prop), memberOf: object ?? UNKNOWN_RECEIVER, leaf: prop };
    }
    case "nested_type_identifier": {
      const name = node.childForFieldName("name");
      const mod = node.childForFieldName("module");
      if (!name) return null;
      return { name: b.text(name), memberOf: mod ? b.text(mod) : null, leaf: name };
    }
    case "generic_type":
      return target(b, node.childForFieldName("name"));
    default:
      return null;
  }
}

function stringArg(b: Builder, args: Node | null): { text: string; node: Node } | null {
  const first = kids(args)[0];
  if (!first) return null;
  if (first.type === "string" || first.type === "template_string") return { text: unquote(b.text(first)), node: first };
  return null;
}

function bindingsFromPattern(b: Builder, pattern: Node | null): ImportBinding[] {
  if (!pattern) return [];
  if (pattern.type === "identifier") return [{ imported: "*", local: b.text(pattern) }];
  if (pattern.type !== "object_pattern") return [];
  const out: ImportBinding[] = [];
  for (const c of kids(pattern)) {
    if (c.type === "shorthand_property_identifier_pattern") out.push({ imported: b.text(c), local: b.text(c) });
    else if (c.type === "pair_pattern") {
      const key = c.childForFieldName("key");
      const value = c.childForFieldName("value");
      if (key && value?.type === "identifier") out.push({ imported: b.text(key), local: b.text(value) });
    }
  }
  return out;
}

function typeOnly(b: Builder, node: Node, keyword: "import" | "export"): boolean {
  return new RegExp(`^${keyword}\\s+type\\b`).test(b.source.slice(node.startIndex, node.startIndex + 16));
}

function specifiers(b: Builder, clause: Node): ImportBinding[] {
  const out: ImportBinding[] = [];
  for (const s of kids(clause)) {
    if (s.type !== "import_specifier" && s.type !== "export_specifier") continue;
    const name = s.childForFieldName("name");
    const alias = s.childForFieldName("alias");
    if (!name) continue;
    const imported = unquote(b.text(name));
    out.push({ imported, local: alias ? unquote(b.text(alias)) : imported });
  }
  return out;
}

function handleImport(b: Builder, node: Node): void {
  const srcNode = node.childForFieldName("source");
  const requireClause = kids(node).find((c) => c.type === "import_require_clause");
  if (requireClause) {
    const s = kids(requireClause).find((c) => c.type === "string");
    const local = kids(requireClause).find((c) => c.type === "identifier");
    if (s) b.addImport(node, { source: unquote(b.text(s)), kind: "require", typeOnly: false, line: b.line(node), bindings: local ? [{ imported: "*", local: b.text(local) }] : [] });
    return;
  }
  if (!srcNode) return;
  const bindings: ImportBinding[] = [];
  const clause = kids(node).find((c) => c.type === "import_clause");
  for (const c of kids(clause)) {
    if (c.type === "identifier") bindings.push({ imported: "default", local: b.text(c) });
    else if (c.type === "namespace_import") {
      const id = kids(c).find((x) => x.type === "identifier");
      bindings.push({ imported: "*", local: id ? b.text(id) : null });
    } else if (c.type === "named_imports") bindings.push(...specifiers(b, c));
  }
  b.addImport(node, { source: unquote(b.text(srcNode)), kind: "static", typeOnly: typeOnly(b, node, "import"), line: b.line(node), bindings });
}

function handleExport(b: Builder, node: Node): void {
  const srcNode = node.childForFieldName("source");
  const bindings: ImportBinding[] = [];
  let hasClause = false;
  for (const c of kids(node)) {
    if (c.type === "export_clause") {
      hasClause = true;
      bindings.push(...specifiers(b, c));
    } else if (c.type === "namespace_export") {
      hasClause = true;
      const id = kids(c)[0];
      bindings.push({ imported: "*", local: id ? b.text(id) : null });
    }
  }
  if (srcNode) {
    if (!hasClause) bindings.push({ imported: "*", local: null });
    b.addImport(node, { source: unquote(b.text(srcNode)), kind: "reexport", typeOnly: typeOnly(b, node, "export"), line: b.line(node), bindings });
    return;
  }
  for (const bd of bindings) b.exports.push({ exported: bd.local ?? bd.imported, local: bd.imported, line: b.line(node) });
  const value = node.childForFieldName("value");
  if (value?.type === "identifier") b.exports.push({ exported: "default", local: b.text(value), line: b.line(node) });
}

function isTopLevelStatement(node: Node): boolean {
  return node.parent?.type === "expression_statement" && node.parent.parent?.type === "program";
}

function handleAssign(b: Builder, node: Node): void {
  if (!isTopLevelStatement(node)) return;
  const left = node.childForFieldName("left");
  const right = node.childForFieldName("right");
  if (!left || !right || left.type !== "member_expression") return;
  const leftText = b.text(left);
  const line = b.line(node);
  if (leftText === "module.exports") {
    if (right.type === "identifier") b.exports.push({ exported: "default", local: b.text(right), line });
    else if (right.type === "object") {
      for (const c of kids(right)) {
        if (c.type === "shorthand_property_identifier") b.exports.push({ exported: b.text(c), local: b.text(c), line });
        else if (c.type === "pair") {
          const key = c.childForFieldName("key");
          const value = c.childForFieldName("value");
          if (key && value?.type === "identifier") b.exports.push({ exported: unquote(b.text(key)), local: b.text(value), line });
        }
      }
    }
    return;
  }
  const m = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/.exec(leftText);
  if (m && right.type === "identifier") b.exports.push({ exported: m[1]!, local: b.text(right), line });
}

function handleCall(b: Builder, node: Node): void {
  const fn = node.childForFieldName("function");
  if (!fn) return;
  const args = node.childForFieldName("arguments");
  if (fn.type === "import") {
    const s = stringArg(b, args);
    if (s) b.addImport(node, { source: s.text, kind: "dynamic", typeOnly: false, line: b.line(node), bindings: [] });
    return;
  }
  if (fn.type === "identifier") {
    const name = b.text(fn);
    if (name === "require") {
      const s = stringArg(b, args);
      if (s) {
        let bindings: ImportBinding[] = [];
        const parent = node.parent;
        if (parent?.type === "variable_declarator" && parent.childForFieldName("value")?.id === node.id) {
          bindings = bindingsFromPattern(b, parent.childForFieldName("name"));
        }
        b.addImport(node, { source: s.text, kind: "require", typeOnly: false, line: b.line(node), bindings });
        return;
      }
    }
    if (testMarker(b, name, args, node)) return;
    b.addRef(node, name, "call");
    return;
  }
  if (fn.type === "member_expression") {
    const obj = fn.childForFieldName("object");
    const prop = fn.childForFieldName("property");
    if (obj?.type === "identifier" && prop && TEST_MODIFIERS.has(b.text(prop)) && testMarker(b, b.text(obj), args, node)) return;
  }
  const t = target(b, fn);
  if (t && fn.type === "member_expression") b.addRef(node, t.name, "call", t.memberOf);
}

function testMarker(b: Builder, name: string, args: Node | null, node: Node): boolean {
  const isSuite = SUITE_FNS.has(name);
  if (!isSuite && !TEST_FNS.has(name)) return false;
  const s = stringArg(b, args);
  if (!s) return false;
  b.addTest(node, isSuite ? "suite" : "test", s.text);
  return true;
}

function handleNew(b: Builder, node: Node): void {
  const t = target(b, node.childForFieldName("constructor"));
  if (t) b.addRef(node, t.name, "call", t.memberOf);
}

function heritage(b: Builder, node: Node): void {
  const add = (n: Node | null, kind: "extends" | "implements"): void => {
    const t = target(b, n);
    if (!t) return;
    b.skip.add(t.leaf.id);
    b.addRef(node, t.name, kind, t.memberOf);
  };
  for (const c of kids(node)) {
    if (c.type === "class_heritage") {
      const clauses = kids(c).filter((x) => x.type === "extends_clause" || x.type === "implements_clause");
      if (clauses.length === 0) {
        add(kids(c)[0] ?? null, "extends");
        continue;
      }
      for (const cl of clauses) {
        const kind = cl.type === "extends_clause" ? "extends" : "implements";
        for (const e of kids(cl)) if (e.type !== "type_arguments") add(e, kind);
      }
    } else if (c.type === "extends_type_clause") {
      for (const e of kids(c)) if (e.type !== "type_arguments") add(e, "extends");
    }
  }
}

/**
 * Record each annotated parameter as a typed binding, so a `b.text(...)` inside the body can be
 * resolved through `Builder` rather than guessed by name (docs/resolution-precision.md). The
 * parameter list is walked directly; a destructured or untyped parameter binds nothing.
 */
function bindParameters(b: Builder, fn: Node): void {
  const params = fn.childForFieldName("parameters") ?? fn.childForFieldName("parameter");
  if (!params) return;
  for (const p of kids(params)) {
    if (p.type === "identifier") continue; // untyped `(x) => ...`
    const pattern = p.childForFieldName("pattern") ?? p.childForFieldName("name");
    const type = p.childForFieldName("type");
    if (!pattern || !type || pattern.type !== "identifier") continue;
    b.addLocal(fn, b.text(pattern), b.text(type));
  }
}

function declare(b: Builder, node: Node, kind: SymbolKind, signature: (name: string) => string, extra?: (idx: number) => void): void {
  b.enter(node);
  if (!inScope(node)) return;
  const { anchor, exportNode } = outer(node);
  const parentIdx = b.current;
  const nameNode = nameOf(b, node);
  const name = nameNode ?? "default";
  const inClass = b.symbols[parentIdx]!.kind === "class";
  const exported = inClass ? memberExported(b, node, parentIdx) : exportNode !== null;
  const idx = b.addSymbol({ node, anchor, name, kind, signature: signature(name), exported, doc: docBefore(b, anchor) });
  if (exportNode && !inClass && exportNode.children.some((c) => c?.type === "default")) {
    b.exports.push({ exported: "default", local: name, line: b.line(node) });
  }
  extra?.(idx);
}

export const ecmaHandlers: Handlers = {
  "def.function": (b, n) => declare(b, n, "function", (name) => callableSig(b, name, n), () => bindParameters(b, n)),
  "def.method": (b, n) => declare(b, n, "method", (name) => callableSig(b, name, n), () => bindParameters(b, n)),
  "def.class": (b, n) => declare(b, n, "class", () => headerSig(b, n), () => heritage(b, n)),
  "def.interface": (b, n) => declare(b, n, "interface", () => headerSig(b, n), () => heritage(b, n)),
  "def.enum": (b, n) => declare(b, n, "enum", () => headerSig(b, n)),
  "def.namespace": (b, n) => declare(b, n, "namespace", () => `namespace ${nameOf(b, n) ?? ""}`),
  "def.type": (b, n) => declare(b, n, "type", () => collapse(b.text(n).replace(/;\s*$/, ""), 200)),
  "def.field": (b, n) => {
    const value = n.childForFieldName("value");
    if (!value || !FN_VALUE.has(value.type)) return;
    declare(b, n, "method", (name) => callableSig(b, name, value));
  },
  "def.var": (b, n) => {
    b.enter(n);
    const nameNode = n.childForFieldName("name");
    const decl = n.parent;
    if (!nameNode || nameNode.type !== "identifier" || !decl) return;
    const value = n.childForFieldName("value");
    // A binding is worth recording even when the variable never becomes a symbol - which is the
    // common case, since a `const` inside a function body is not in scope for declaration.
    // `const g: Graph = ...` and `const r = new Resolver(...)` both name the receiver's type.
    const annotation = n.childForFieldName("type");
    if (annotation) b.addLocal(n, b.text(nameNode), b.text(annotation));
    else if (value?.type === "new_expression") {
      const ctor = value.childForFieldName("constructor");
      if (ctor) b.addLocal(n, b.text(nameNode), b.text(ctor));
    }
    if (!inScope(n)) return;
    const isFn = value !== null && FN_VALUE.has(value.type);
    const name = b.text(nameNode);
    const keyword = decl.firstChild ? b.text(decl.firstChild) : "const";
    const declarators = kids(decl).filter((c) => c.type === "variable_declarator");
    const { anchor, exportNode } = outer(declarators.length === 1 ? decl : n);
    const exported = exportNode !== null || (declarators.length !== 1 && outer(decl).exportNode !== null);
    if (!isFn && !exported) return;
    const kind: SymbolKind = isFn ? "function" : keyword === "const" ? "const" : "variable";
    const type = n.childForFieldName("type");
    const signature = isFn ? callableSig(b, name, value!) : `${keyword} ${name}${type ? b.text(type) : ""}`;
    b.addSymbol({ node: n, anchor, name, kind, signature, exported, doc: docBefore(b, anchor) });
  },
  import: (b, n) => handleImport(b, n),
  export: (b, n) => handleExport(b, n),
  assign: (b, n) => handleAssign(b, n),
  call: (b, n) => handleCall(b, n),
  new: (b, n) => handleNew(b, n),
  argref: (b, n) => {
    if (b.skip.has(n.id)) return;
    const name = b.text(n);
    if (name !== "undefined" && name !== "require") b.addRef(n, name, "reference");
  },
  typeref: (b, n) => {
    if (b.skip.has(n.id)) return;
    const name = b.text(n);
    if (name.length < 2 || BUILTIN_TYPES.has(name)) return;
    const parent = n.parent;
    if (parent && parent.type !== "nested_type_identifier" && parent.childForFieldName("name")?.id === n.id) return;
    if (parent?.type === "nested_type_identifier") {
      if (parent.childForFieldName("name")?.id !== n.id) return;
      const mod = parent.childForFieldName("module");
      b.addRef(n, name, "reference", mod ? b.text(mod) : null);
      return;
    }
    b.addRef(n, name, "reference");
  },
  jsx: (b, n) => {
    if (n.type === "member_expression") {
      const t = target(b, n);
      if (t) b.addRef(n, t.name, "reference", t.memberOf);
      return;
    }
    const name = b.text(n);
    if (/^[A-Z]/.test(name)) b.addRef(n, name, "reference");
  },
  branch: (b, n) => b.branch(n),
};

/** Doc for the file itself: a leading JSDoc block separated from the first statement, or tagged `@fileoverview`. */
export function ecmaModuleDoc(source: string, root: Node): string {
  const first = root.firstChild;
  if (!first || first.type !== "comment") return "";
  const t = source.slice(first.startIndex, first.endIndex);
  if (!isJsDoc(t)) return "";
  const next = first.nextSibling;
  const detached = !next || next.startPosition.row > first.endPosition.row + 1;
  return detached || /@(fileoverview|module|file)\b/.test(t) ? cleanComment(t) : "";
}

export function ecmaFinish(b: Builder, root: Node): void {
  const exportedNames = new Set(b.exports.map((e) => e.local));
  for (const s of b.symbols) if (s.parent === 0 && exportedNames.has(s.name)) s.exported = true;
  b.entry = /import\.meta\.main|require\.main\s*===\s*module/.test(b.source);
  void root;
}
