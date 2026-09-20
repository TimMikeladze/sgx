export const UNKNOWN_RECEIVER = "?";

/** Plain, worker-safe records produced by the parsers (docs/spec.md §2). */

export type LangId = "typescript" | "tsx" | "javascript" | "python" | "go" | "rust" | "csharp" | "java" | "php" | "ruby" | "lua" | "racket" | "sql" | "json" | "yaml" | "markdown" | "html" | "css" | "graphql";

export type SymbolKind =
  | "module"
  | "function"
  | "method"
  | "class"
  | "struct"
  | "interface"
  | "type"
  | "enum"
  | "namespace"
  | "const"
  | "variable"
  | "section"
  | "key"
  | "selector"
  | "property"
  | "element"
  | "field"
  | "operation"
  | "fragment"
  | "table"
  | "view"
  | "column"
  | "route"
  | "page"
  | "layout"
  | "middleware"
  | "proxy";

export interface SymbolRecord {
  name: string;
  /** Dotted path within the file (`SessionStore.get`, Go `Greeter.Greet`); "" for the module symbol. */
  qualname: string;
  kind: SymbolKind;
  /** Index of the enclosing symbol in `symbols` (the module symbol is 0); null only for the module itself. */
  parent: number | null;
  /** 1-based inclusive lines. The range covers the whole declaration, `export` keyword and all. */
  startLine: number;
  endLine: number;
  /** UTF-8 byte offsets into the file (BOM included). */
  startByte: number;
  endByte: number;
  /**
   * Compact header: `login(user: User): Session` for callables, `class A extends B`,
   * `interface User`, `type Role = …`, `const x: T`. No `export`, no body.
   */
  signature: string;
  /** First doc comment (JSDoc, docstring, Go comment) with comment markers removed; "" when absent. */
  doc: string;
  exported: boolean;
  /** 1 + branch nodes directly inside this symbol (nested symbols count their own). */
  complexity: number;
  /** Bun.hash (base 36) of the signature and of the symbol's full source text. */
  sigHash: string;
  bodyHash: string;
}

export type RefKind = "call" | "reference" | "import" | "extends" | "implements";

/** An unresolved reference as written; resolution is T3's. */
export interface RefRecord {
  /** Index of the enclosing symbol. */
  from: number;
  name: string;
  /**
   * Receiver text of `x.foo()` / `pkg.Type` when it is a plain dotted name, `UNKNOWN_RECEIVER`
   * when a receiver exists but cannot be named, null when there is no receiver at all.
   */
  memberOf: string | null;
  kind: RefKind;
  line: number;
  /** For `import` refs: the module specifier as written. */
  importSource: string | null;
}

/**
 * A name bound to a declared type in some scope: `b: Builder`, `const g: Graph`, `x = new Thing()`.
 * The resolver reads these to bind a member call's receiver before it falls back to name matching
 * (docs/resolution-precision.md). Only the base type name is kept - generics, arrays, unions and
 * optionals are stripped, and anything it cannot reduce to one name is not recorded.
 */
export interface BindingRecord {
  /** Index of the scope symbol the binding is visible in. */
  from: number;
  name: string;
  type: string;
}

export interface ImportBinding {
  /** `default`, `*` (namespace / whole module / star), or the exported name. */
  imported: string;
  /** Local name; null for `export * from` and `from x import *`. */
  local: string | null;
}

export interface ImportRecord {
  /** Module specifier as written (`./a.ts`, `.models`, `example.com/mini/greeter`). */
  source: string;
  kind: "static" | "require" | "dynamic" | "reexport";
  typeOnly: boolean;
  line: number;
  /** Empty for side-effect imports and dynamic imports. */
  bindings: ImportBinding[];
}

/** `export { local as exportedName }`, default exports and CommonJS `module.exports`. */
export interface ExportRecord {
  exported: string;
  local: string;
  line: number;
}

/** A test declared inside a file: `describe`/`it`/`test` calls, `test_*` functions, Go `TestXxx`. */
export interface TestMarker {
  kind: "suite" | "test";
  name: string;
  line: number;
  /** Index of the enclosing symbol. */
  symbol: number;
}

/**
 * What a document says about itself in its front matter (docs/documents.md). `covers` is the one
 * that carries weight: the globs a document claims to govern, which become `documents` edges.
 */
export interface DocMeta {
  title: string;
  description: string;
  owner: string;
  status: string;
  covers: string[];
}

/** A repository path a document points at, and how sure the pointer is. */
export interface DocLink {
  /** Path as written, relative to the document. */
  path: string;
  /** Fragment naming a symbol in that file, or null for the file itself. */
  symbol: string | null;
  /** 0.9 for a real link, 0.7 for a fenced block's info string. Front-matter `covers` is 1.0. */
  confidence: number;
  line: number;
}

export type SkipReason = "unsupported-language" | "binary" | "too-large" | "unreadable" | "timeout" | "error";

export interface ParseRequest {
  /** Repo-relative path, echoed in the result and used for language detection. */
  path: string;
  /** Source text. When absent the worker reads `absPath`. */
  source?: string;
  absPath?: string;
}

export interface ParseResult {
  path: string;
  lang: LangId | null;
  /** `ok`; `partial` when the syntax tree had errors (extraction still ran); `skipped`. */
  status: "ok" | "partial" | "skipped";
  skipped?: SkipReason;
  error?: string;
  /** Byte size and line count of the content. */
  size: number;
  loc: number;
  /** Bun.hash (base 36) of the raw content; empty when skipped before reading. */
  hash: string;
  symbols: SymbolRecord[];
  refs: RefRecord[];
  imports: ImportRecord[];
  exports: ExportRecord[];
  tests: TestMarker[];
  /** Names bound to a declared type, for receiver resolution. */
  locals: BindingRecord[];
  /** Looks like a program entry point (`main()`, `__main__` guard, `import.meta.main`). */
  entry: boolean;
  /** Front matter, when the file has any. */
  doc?: DocMeta;
  /** Paths this document points at; empty for everything that is not a document. */
  docLinks?: DocLink[];
}

export const MAX_PARSE_BYTES = 1_000_000;
