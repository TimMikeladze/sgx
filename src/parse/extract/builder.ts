import type { Node } from "@vscode/tree-sitter-wasm";
import type {
  BindingRecord,
  ExportRecord,
  ImportRecord,
  RefKind,
  RefRecord,
  SymbolKind,
  SymbolRecord,
  TestMarker,
} from "../types.ts";

/** Maps tree-sitter string indexes (UTF-16 units) to UTF-8 byte offsets. */
export class ByteMap {
  private table: Uint32Array | null = null;
  constructor(source: string, private readonly bom: number) {
    // eslint-disable-next-line no-control-regex
    if (/[^\x00-\x7f]/.test(source)) {
      const t = new Uint32Array(source.length + 1);
      let bytes = 0;
      for (let i = 0; i < source.length; i++) {
        t[i] = bytes;
        const c = source.charCodeAt(i);
        if (c < 0x80) bytes += 1;
        else if (c < 0x800) bytes += 2;
        else if (c >= 0xd800 && c <= 0xdbff) bytes += 4; // the low surrogate adds nothing
        else if (c >= 0xdc00 && c <= 0xdfff) bytes += 0;
        else bytes += 3;
      }
      t[source.length] = bytes;
      this.table = t;
    }
  }
  toByte(index: number): number {
    return this.bom + (this.table ? (this.table[index] ?? 0) : index);
  }
}

export interface NewSymbol {
  /** The captured node; nesting of later captures is decided by its range. */
  node: SourceSpan;
  /** The node whose range, doc and hash define the symbol (wraps `export`, decorators). */
  anchor: SourceSpan;
  name: string;
  kind: SymbolKind;
  signature: string;
  exported: boolean;
  doc?: string;
  /** Override the parent and qualified name (Go methods). */
  parent?: number;
  qualname?: string;
}

/** Tree-sitter nodes and text scanners share this source-location interface. */
export interface SourceSpan {
  startIndex: number;
  endIndex: number;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
}

export const hashOf = (s: string): string => Bun.hash(s).toString(36);

export function collapse(s: string, max = 300): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

/** Accumulates one file's extraction. Captures must arrive in document order. */
/**
 * The single base name of a type annotation, or null when there is not one: `Builder` from
 * `Builder`, `b: Builder`, `Builder<T>`, `Builder | undefined`, `readonly Builder[]`, `Promise<T>`
 * from `Promise<Graph>`. A union of two real types, a literal and an inline object all give null -
 * the point is to bind receivers we are sure about, not to guess.
 */
export function baseTypeName(annotation: string): string | null {
  let t = annotation.trim().replace(/^[:=]\s*/, "").trim();
  t = t.replace(/^(readonly|new)\s+/, "").trim();
  // Drop nullish union members, then require what is left to be one type.
  const parts = t.split("|").map((x) => x.trim()).filter((x) => x !== "" && x !== "null" && x !== "undefined");
  if (parts.length !== 1) return null;
  t = parts[0]!.replace(/\[\]$/, "").replace(/[?!]$/, "").trim();
  const generic = t.indexOf("<");
  if (generic > 0) t = t.slice(0, generic).trim();
  const name = t.slice(t.lastIndexOf(".") + 1).trim();
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : null;
}

export class Builder {
  readonly symbols: SymbolRecord[] = [];
  readonly refs: RefRecord[] = [];
  readonly imports: ImportRecord[] = [];
  readonly exports: ExportRecord[] = [];
  readonly tests: TestMarker[] = [];
  readonly locals: BindingRecord[] = [];
  /** Node ids already reported as another kind of ref (heritage, qualified types). */
  readonly skip = new Set<number>();
  entry = false;
  private readonly branches: number[] = [];
  private readonly stack: { index: number; end: number }[] = [];
  private readonly ranges: { start: number; end: number }[] = [];
  private readonly seen = new Set<string>();

  constructor(
    readonly source: string,
    readonly path: string,
    private readonly bytes: ByteMap,
    readonly lineCount: number,
    readonly size: number,
    moduleDoc: string,
  ) {
    const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]*$/, "") || path;
    this.symbols.push({
      name,
      qualname: "",
      kind: "module",
      parent: null,
      startLine: 1,
      endLine: Math.max(1, lineCount),
      startByte: 0,
      endByte: size,
      signature: "",
      doc: moduleDoc,
      exported: false,
      complexity: 1,
      sigHash: hashOf(""),
      bodyHash: "",
    });
    this.branches.push(0);
    this.stack.push({ index: 0, end: Infinity });
    this.ranges.push({ start: 0, end: Infinity });
  }

  text(node: SourceSpan): string {
    return this.source.slice(node.startIndex, node.endIndex);
  }

  line(node: SourceSpan): number {
    return node.startPosition.row + 1;
  }

  /** Pop symbols that ended before `node` and return the innermost enclosing symbol. */
  enter(node: SourceSpan): number {
    const stack = this.stack;
    while (stack.length > 1 && stack[stack.length - 1]!.end <= node.startIndex) stack.pop();
    return stack[stack.length - 1]!.index;
  }

  get current(): number {
    return this.stack[this.stack.length - 1]!.index;
  }

  addSymbol(s: NewSymbol): number {
    const parent = s.parent ?? this.enter(s.node);
    const parentSym = this.symbols[parent]!;
    const qualname = s.qualname ?? (parentSym.qualname ? `${parentSym.qualname}.${s.name}` : s.name);
    const a = s.anchor;
    const endRow = a.endPosition.column === 0 && a.endPosition.row > a.startPosition.row ? a.endPosition.row : a.endPosition.row + 1;
    const signature = collapse(s.signature);
    const index = this.symbols.length;
    this.symbols.push({
      name: s.name,
      qualname,
      kind: s.kind,
      parent,
      startLine: a.startPosition.row + 1,
      endLine: Math.max(endRow, a.startPosition.row + 1),
      startByte: this.bytes.toByte(a.startIndex),
      endByte: this.bytes.toByte(a.endIndex),
      signature,
      doc: s.doc ?? "",
      exported: s.exported,
      complexity: 1,
      sigHash: hashOf(signature),
      bodyHash: hashOf(this.source.slice(a.startIndex, a.endIndex)),
    });
    this.branches.push(0);
    this.stack.push({ index, end: s.node.endIndex });
    this.ranges.push({ start: s.node.startIndex, end: s.node.endIndex });
    return index;
  }

  branch(node: SourceSpan): void {
    this.branches[this.enter(node)]!++;
  }

  addRef(node: SourceSpan, name: string, kind: RefKind, memberOf: string | null = null, importSource: string | null = null): void {
    if (!name) return;
    // Text extractors may discover references after collecting all declarations. Resolve
    // ownership from ranges instead of relying on the forward-only declaration stack.
    let from = 0;
    let width = Infinity;
    for (let i = 1; i < this.ranges.length; i++) {
      const r = this.ranges[i]!;
      if (r.start <= node.startIndex && r.end >= node.endIndex && r.end - r.start < width) {
        from = i;
        width = r.end - r.start;
      }
    }
    const line = this.line(node);
    const key = `${from}\0${kind}\0${name}\0${memberOf ?? ""}\0${line}\0${importSource ?? ""}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.refs.push({ from, name, memberOf, kind, line, importSource });
  }

  /**
   * Record `name` as holding a value of type `type` inside the scope enclosing `node`. The type is
   * reduced to a single base name; callers pass the annotation text and `baseTypeName` strips it.
   */
  addLocal(node: SourceSpan, name: string, type: string | null | undefined): void {
    if (!name || !type) return;
    const base = baseTypeName(type);
    if (base) this.locals.push({ from: this.enter(node), name, type: base });
  }

  /** A binding whose type is already normalised by the language (Rust keeps `Mutex<Lake>`). */
  addTypedLocal(node: SourceSpan, name: string, type: string): void {
    this.locals.push({ from: this.enter(node), name, type });
  }

  addImport(node: SourceSpan, rec: ImportRecord): void {
    this.imports.push(rec);
    for (const b of rec.bindings) this.addRef(node, b.imported, "import", null, rec.source);
    if (rec.bindings.length === 0) this.addRef(node, "*", "import", null, rec.source);
  }

  addTest(node: SourceSpan, kind: "suite" | "test", name: string): void {
    this.tests.push({ kind, name, line: this.line(node), symbol: this.enter(node) });
  }

  finish(): SymbolRecord[] {
    for (let i = 0; i < this.symbols.length; i++) this.symbols[i]!.complexity = 1 + this.branches[i]!;
    return this.symbols;
  }
}

/** `a.b.c` from identifier/member chains (iterative: hostile input can nest deeply); null for anything else. */
export function dottedName(b: Builder, node: Node | null, memberType: string, memberObject: string, memberProp: string): string | null {
  const parts: string[] = [];
  let n: Node | null = node;
  while (n) {
    if (n.type === memberType) {
      const prop = n.childForFieldName(memberProp);
      if (!prop) return null;
      parts.push(b.text(prop));
      n = n.childForFieldName(memberObject);
    } else if (n.type === "identifier" || n.type === "this" || n.type === "super" || n.type === "package_identifier" || n.type === "field_identifier") {
      parts.push(b.text(n));
      break;
    } else return null;
  }
  const s = parts.reverse().join(".");
  return s.length > 0 && s.length <= 120 ? s : null;
}

/** Strip comment markers from a JSDoc block or `//` run. */
export function cleanComment(raw: string): string {
  const lines = raw.replace(/\r/g, "").split("\n").map((l) => {
    let s = l.trim();
    s = s.replace(/^\/\*\*?/, "").replace(/\*\/$/, "").replace(/^\/\/\/?/, "");
    s = s.replace(/^\*\s?/, "");
    return s.replace(/^ /, "").trimEnd();
  });
  while (lines.length && lines[0] === "") lines.shift();
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

/** Comments directly above `node` (no blank line between); `pred` picks which kinds count. */
export function commentsAbove(b: Builder, node: Node, pred: (text: string) => boolean): string {
  const picked: string[] = [];
  let row = node.startPosition.row;
  let prev = node.previousSibling;
  while (prev && (prev.type === "comment" || prev.type === "line_comment" || prev.type === "block_comment")) {
    if (prev.endPosition.row < row - 1) break;
    const t = b.text(prev);
    if (!pred(t)) break;
    picked.unshift(t);
    row = prev.startPosition.row;
    prev = prev.previousSibling;
  }
  return cleanComment(picked.join("\n"));
}

/** Text without surrounding quotes/backticks, for string literals of any grammar. */
export function unquote(s: string): string {
  const m = /^[a-zA-Z]{0,2}("""|'''|"|'|`)([\s\S]*)$/.exec(s.trim());
  if (!m) return s;
  const q = m[1]!;
  const rest = m[2]!;
  return rest.endsWith(q) ? rest.slice(0, rest.length - q.length) : rest;
}

/** Named children without the `null` holes the typings allow. */
export function kids(node: Node | null | undefined): Node[] {
  return node ? node.namedChildren.filter((c): c is Node => c !== null) : [];
}

/** Children of a field without the `null` holes the typings allow. */
export function fieldKids(node: Node, field: string): Node[] {
  return node.childrenForFieldName(field).filter((c): c is Node => c !== null);
}
