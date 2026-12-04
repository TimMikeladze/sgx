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

function addNamed(b: Builder, node: Node, kind: "struct" | "enum" | "interface" | "type" | "const" | "namespace"): number | null {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return null;
  const name = b.text(nameNode);
  const keyword = kind === "interface" ? "trait" : kind === "namespace" ? "mod" : kind;
  return b.addSymbol({ node, anchor: node, name, kind, signature: `${keyword} ${header(b, node).replace(new RegExp(`^(?:${keyword}|type|const)\\s+`), "")}`, exported: visible(node), doc: doc(b, node) });
}

function functionSignature(b: Builder, node: Node, name: string): string {
  const params = node.childForFieldName("parameters");
  const ret = node.childForFieldName("return_type");
  const generics = node.childForFieldName("type_parameters");
  return `${name}${generics ? b.text(generics) : ""}${params ? b.text(params) : "()"}${ret ? ` -> ${b.text(ret)}` : ""}`;
}

/** Pointers and guards a method call sees through: `arc.publish()` calls the inner type's method. */
export const RUST_DEREF = new Set(["Box", "Arc", "Rc", "Cow", "MutexGuard", "RwLockReadGuard", "RwLockWriteGuard", "Ref", "RefMut"]);
/** Containers whose methods the resolver types (docs/v2/shell-reads-and-rust-methods.md); they keep their argument. */
export const RUST_CONTAINERS = new Set(["Option", "Result", "Mutex", "RwLock", "RefCell"]);

/**
 * A Rust type as the resolver reads it: `&mut Lake`, `Arc<Lake>` and `crate::catalog::Lake` are `Lake`;
 * `Arc<Mutex<Lake>>` is `Mutex<Lake>`; `Self` is the impl's type. Containers keep their first argument
 * (`?` when it can't be read). A repository type keeps only its name. A leaf type written with another
 * crate's path keeps the path (`reqwest::Client`, `dux_lake::Lake`): its last segment alone could match an
 * unrelated repo type. The resolver links it only when the path is a workspace crate.
 */
export function rustType(raw: string, self: string | null, depth = 0): string | null {
  if (depth > 6) return null;
  let t = raw.trim();
  // `impl Trait` and `dyn Trait` are the trait: a method called on them is the trait's.
  for (let i = 0; i < 4; i++) t = t.replace(/^&\s*(?:'\w+\s+)?/, "").replace(/^(?:mut|dyn|impl)\s+/, "").trim();
  t = t.replace(/\s*\+[\s\S]*$/, "");
  const m = /^((?:\w+::)*)(\w+)\s*(?:<([\s\S]*)>)?$/.exec(t);
  if (!m) return null;
  const [, path, head, args] = m as unknown as [string, string, string, string | undefined];
  if (head === "Self") return self;
  if (RUST_DEREF.has(head)) {
    const inner = args === undefined ? null : firstTypeArg(head === "Cow" ? args.replace(/^\s*'\w+\s*,/, "") : args);
    return inner ? rustType(inner, self, depth + 1) : null;
  }
  if (RUST_CONTAINERS.has(head)) {
    const inner = args === undefined ? null : firstTypeArg(args);
    return `${head}<${(inner && rustType(inner, self, depth + 1)) ?? "?"}>`;
  }
  // Another crate's path is kept: the resolver follows workspace crates and treats the rest as outside.
  if (path && !/^(?:crate|self|super)::/.test(path)) return /^[A-Za-z_]\w*$/.test(head) ? `${path}${head}` : "!";
  return /^[A-Za-z_]\w*$/.test(head) ? head : null;
}

/** The first type argument of `A, B` or `'a, T`, skipping lifetimes and nested generics' commas. */
function firstTypeArg(args: string): string | null {
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= args.length; i++) {
    const c = args[i];
    if (c === "<" || c === "(" || c === "[") depth++;
    else if (c === ">" || c === ")" || c === "]") depth--;
    else if ((c === "," && depth === 0) || i === args.length) {
      const part = args.slice(start, i).trim();
      if (part && !part.startsWith("'")) return part;
      start = i + 1;
    }
  }
  return null;
}

/**
 * The type a `let` value produces, when the source says: `Type { .. }`, `Type::f(..)` (a guess that
 * `f` builds a `Type`, as `new`, `open` and `create` do), `Arc::new(inner)` (the inner value's
 * type), each also behind `?`, `.await`, `.unwrap()` or `.expect(..)`.
 */
function valueType(b: Builder, value: Node | null, self: string | null, depth = 0): string | null {
  if (!value || depth > 6) return null;
  switch (value.type) {
    case "try_expression":
    case "await_expression":
    case "parenthesized_expression":
      return valueType(b, value.namedChildren[0] ?? null, self, depth + 1);
    case "struct_expression": {
      const name = value.childForFieldName("name");
      return name ? rustType(b.text(name), self) : null;
    }
    case "call_expression": {
      const fn = value.childForFieldName("function");
      if (!fn) return null;
      if (fn.type === "field_expression") {
        const field = fn.childForFieldName("field");
        return field && /^(?:unwrap|expect|unwrap_or_default)$/.test(b.text(field)) ? valueType(b, fn.childForFieldName("value"), self, depth + 1) : null;
      }
      if (fn.type !== "scoped_identifier") return null;
      const path = fn.childForFieldName("path");
      if (!path) return null;
      const head = b.text(path).replace(/^.*::/, "");
      const arg = value.childForFieldName("arguments")?.namedChildren[0] ?? null;
      if (RUST_DEREF.has(head)) return valueType(b, arg, self, depth + 1);
      if (RUST_CONTAINERS.has(head)) return `${head}<${valueType(b, arg, self, depth + 1) ?? "?"}>`;
      // `tokio::task::spawn_blocking(..)` is a function path, not a type.
      if (!/^[A-Z]/.test(head) && head !== "Self") return null;
      return rustType(b.text(path), self);
    }
    default:
      return null;
  }
}

/**
 * Field types of a struct, as locals of the struct symbol named `.lake` or `.0`: the dot keeps them from
 * ever reading as a variable. `self.0.data.lake` is typed one field at a time from these.
 */
function bindFields(b: Builder, node: Node, idx: number): void {
  const body = node.childForFieldName("body");
  const self = node.childForFieldName("name");
  const owner = self ? b.text(self) : null;
  if (!body) return;
  if (body.type === "field_declaration_list") {
    for (const f of kids(body)) {
      if (f.type !== "field_declaration") continue;
      const name = f.childForFieldName("name");
      const type = f.childForFieldName("type");
      const t = name && type ? rustType(b.text(type), owner) : null;
      if (name && t) b.locals.push({ from: idx, name: `.${b.text(name)}`, type: t });
    }
  } else if (body.type === "ordered_field_declaration_list") {
    let i = 0;
    for (const f of kids(body)) {
      if (!f.isNamed || f.type === "visibility_modifier" || f.type === "attribute_item" || f.type.endsWith("comment")) continue;
      const t = rustType(b.text(f), owner);
      if (t) b.locals.push({ from: idx, name: `.${i}`, type: t });
      i++;
    }
  }
}

/**
 * A call's receiver as a chain the resolver can type step by step: `lake.lock().map_err()?`,
 * `self.0.data.lake`, `Lake::open()?`, `helper().await`. Arguments are dropped. Null for anything else
 * (an index, a closure, a macro), which the call records as an unknown receiver.
 */
function receiverChain(b: Builder, n: Node | null, depth = 0): string | null {
  if (!n || depth > 8) return null;
  const inner = (x: Node | null | undefined, suffix: string): string | null => {
    const v = receiverChain(b, x ?? null, depth + 1);
    return v ? `${v}${suffix}` : null;
  };
  switch (n.type) {
    case "identifier":
      return b.text(n);
    case "self":
      return "self";
    case "field_expression": {
      const field = n.childForFieldName("field");
      return field ? inner(n.childForFieldName("value"), `.${b.text(field)}`) : null;
    }
    case "call_expression": {
      const fn = n.childForFieldName("function");
      if (fn?.type === "field_expression") {
        const field = fn.childForFieldName("field");
        return field ? inner(fn.childForFieldName("value"), `.${b.text(field)}()`) : null;
      }
      if (fn?.type === "identifier") return `${b.text(fn)}()`;
      if (fn?.type === "scoped_identifier") {
        const raw = b.text(fn).replace(/\s+/g, "");
        return /^\w+(?:::\w+)+$/.test(raw) ? `${raw}()` : null;
      }
      return null;
    }
    case "try_expression":
      return inner(n.namedChildren[0], "?");
    case "await_expression":
      return inner(n.namedChildren[0], ".await");
    case "parenthesized_expression":
      return receiverChain(b, n.namedChildren[0] ?? null, depth + 1);
    case "reference_expression":
      return receiverChain(b, n.childForFieldName("value"), depth + 1);
    default:
      return null;
  }
}

/** `name` of an identifier pattern, also `mut name`; destructuring binds nothing. */
function patternName(b: Builder, pattern: Node | null): string | null {
  if (!pattern) return null;
  const name = b.text(pattern).replace(/^(?:ref\s+)?mut\s+/, "").trim();
  return /^[a-z_]\w*$/.test(name) ? name : null;
}

/** Typed parameters: `lake: &mut Lake` makes `lake.publish()` a call on `Lake`. */
function bindParameters(b: Builder, fn: Node, self: string | null): void {
  const params = fn.childForFieldName("parameters");
  if (!params) return;
  for (const p of kids(params)) {
    if (p.type !== "parameter") continue;
    const name = patternName(b, p.childForFieldName("pattern"));
    const type = p.childForFieldName("type");
    const base = name && type ? rustType(b.text(type), self) : null;
    if (name && base) b.addTypedLocal(fn, name, base);
  }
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
  if (!declarationOnly) bindParameters(b, node, owner);
  const attr = node.previousNamedSibling;
  if (!declarationOnly && attr?.type === "attribute_item" && /#\s*\[\s*(?:[\w:]+::)?test\b/.test(b.text(attr))) {
    b.tests.push({ kind: "test", name, line: b.line(node), symbol: idx });
  }
}

function handleUse(b: Builder, node: Node): void {
  const raw = b.text(node).replace(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+/, "").replace(/;\s*$/, "").trim();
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
  // `pub use catalog::Lake` makes `Lake` part of this module, so lookups through it follow the binding.
  const kind = visible(node) ? "reexport" : "static";
  b.addImport(node, { source, kind, typeOnly: false, line: b.line(node), bindings });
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
  "def.struct": (b, n) => {
    const idx = addNamed(b, n, "struct");
    if (idx !== null) bindFields(b, n, idx);
  },
  "def.enum": (b, n) => addNamed(b, n, "enum"),
  "def.trait": (b, n) => addNamed(b, n, "interface"),
  "def.type": (b, n) => addNamed(b, n, "type"),
  "def.const": (b, n) => addNamed(b, n, "const"),
  import: (b, n) => handleUse(b, n),
  local: (b, n) => {
    const name = patternName(b, n.childForFieldName("pattern"));
    if (!name) return;
    const self = implType(b, n);
    const annotation = n.childForFieldName("type");
    const value = n.childForFieldName("value");
    // `let lake = self.0.data.lake.clone()`: kept as `=chain`, typed by the resolver when `lake` is used.
    const chain = annotation ? null : receiverChain(b, value);
    const type = annotation ? rustType(b.text(annotation), self) : (valueType(b, value, self) ?? (chain && chain.length <= 200 ? `=${chain}` : null));
    if (type) b.addTypedLocal(n, name, type);
  },
  call: (b, n) => {
    const fn = n.childForFieldName("function");
    if (!fn) return;
    if (fn.type === "identifier") b.addRef(n, b.text(fn), "call");
    else if (fn.type === "field_expression") {
      const field = fn.childForFieldName("field");
      // A receiver we cannot name is still a receiver (docs/resolution-precision.md).
      const receiver = receiverChain(b, fn.childForFieldName("value"));
      if (field) b.addRef(n, b.text(field), "call", receiver && receiver.length <= 200 ? receiver : UNKNOWN_RECEIVER);
    } else {
      const raw = b.text(fn);
      const i = raw.lastIndexOf("::");
      // `results::save()`, `Lake::open()`: the trailing `::` marks a path, which never names a local.
      if (i > 0) b.addRef(n, raw.slice(i + 2), "call", `${raw.slice(0, i)}::`);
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
