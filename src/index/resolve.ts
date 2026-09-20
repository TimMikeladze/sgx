import type { Graph } from "../db/graph.ts";
import { languageMeta } from "../parse/language-meta.ts";
import { UNKNOWN_RECEIVER } from "../parse/types.ts";
import { buildFileIndex, ModuleResolver, type FileIndex } from "./modules.ts";

/** Confidence of each resolution rule (docs/spec.md §3). */
export const CONFIDENCE = { import: 1.0, sameScope: 0.9, unique: 0.5, ambiguous: 0.2 } as const;
/** An ambiguous name match links at most this many candidates; more is too vague to claim. */
export const MAX_AMBIGUOUS = 5;

export interface RefRow {
  id: number;
  file_id: number;
  from_symbol_id: number;
  name: string;
  member_of: string | null;
  kind: string;
  line: number;
  import_source: string | null;
}

interface SymInfo {
  id: number;
  file_id: number;
  parent_id: number | null;
  name: string;
  qualname: string;
  kind: string;
  exported: number;
}

interface Binding {
  source: string;
  imported: string;
  local: string | null;
  kind: string;
  targets: number[];
}

interface FileBindings {
  byLocal: Map<string, Binding>;
  /** `export * from` bindings. */
  stars: Binding[];
}

export interface EdgeOut {
  src: number;
  dst: number;
  kind: string;
  confidence: number;
  line: number;
}

const EDGE_KIND: Record<string, string> = {
  call: "calls",
  reference: "references",
  import: "imports",
  extends: "extends",
  implements: "implements",
};
const SELF_RECEIVERS = new Set(["this", "self", "cls", "super"]);
const SCOPE_KINDS = new Set(["function", "method", "const", "variable"]);
const CLASS_KINDS = new Set(["class", "struct", "interface", "enum"]);
/** A symbol nested inside one of these is a local: no other file can name it (gate E). */
const FUNCTION_KINDS = new Set(["function", "method"]);

/**
 * Language globals whose members belong to the runtime, not to this repo. `JSON.parse`,
 * `Bun.file(...)`, `Object.keys` must never match a user symbol that happens to share the name.
 * Only consulted when the name is not bound by an import or declared in the file.
 */
const GLOBAL_NAMESPACES = new Set([
  "JSON", "Math", "Object", "Array", "Date", "Number", "String", "Boolean", "Symbol", "BigInt",
  "Promise", "Reflect", "Proxy", "RegExp", "Error", "Map", "Set", "WeakMap", "WeakSet",
  "globalThis", "console", "process", "performance", "crypto", "Bun", "Deno", "Intl",
  "ArrayBuffer", "DataView", "Uint8Array", "TextEncoder", "TextDecoder", "URL", "Buffer",
  "document", "window", "navigator", "localStorage", "sessionStorage", "fetch",
]);
const STRICT_EXPORT = new Set(["typescript", "tsx", "javascript", "rust", "csharp", "java"]);

/**
 * Built-in methods of each resolver family (docs/resolution-precision.md). A member call whose
 * receiver we could not bind — a local, a parameter, a call result — and whose name is one of
 * these belongs to the language, not to a user symbol, so rules 3-4 claim nothing. Only names
 * the runtime itself defines belong here; "generic-sounding" is not a reason.
 */
const BUILTIN_METHODS: Record<string, Set<string>> = {
  ecma: new Set([
    "push", "pop", "shift", "unshift", "slice", "splice", "concat", "join", "indexOf", "lastIndexOf",
    "includes", "find", "findIndex", "findLast", "findLastIndex", "filter", "map", "reduce", "reduceRight",
    "forEach", "some", "every", "sort", "reverse", "flat", "flatMap", "fill", "copyWithin", "at",
    "keys", "values", "entries", "get", "set", "has", "add", "delete", "clear",
    "test", "exec", "match", "matchAll", "replace", "replaceAll", "split",
    "trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "startsWith", "endsWith",
    "padStart", "padEnd", "repeat", "charAt", "charCodeAt", "codePointAt", "substring", "substr",
    "normalize", "localeCompare", "toString", "toLocaleString", "valueOf", "toJSON",
    "then", "catch", "finally", "call", "apply", "bind",
    "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
    "toFixed", "toPrecision", "toExponential", "getTime", "toISOString",
  ]),
  python: new Set([
    "append", "extend", "insert", "remove", "pop", "clear", "index", "count", "sort", "reverse", "copy",
    "keys", "values", "items", "get", "setdefault", "update", "popitem", "add", "discard",
    "union", "intersection", "difference", "join", "split", "rsplit", "splitlines",
    "strip", "lstrip", "rstrip", "replace", "startswith", "endswith", "find", "rfind",
    "format", "format_map", "encode", "decode", "lower", "upper", "title", "capitalize", "casefold",
    "zfill", "ljust", "rjust", "center", "partition", "rpartition",
    "isdigit", "isalpha", "isalnum", "isspace",
  ]),
};

const SYM_COLS = "id, file_id, parent_id, name, qualname, kind, exported";

/**
 * Turns unresolved refs into confidence-weighted edges, best rule first:
 * import binding 1.0, same scope 0.9, unique name 0.5, ambiguous name 0.2 each (<= 5).
 * Lookups are memoised for one batch, so create a fresh Resolver per index batch
 * (after that batch's symbols, imports and exports are written).
 */
export class Resolver {
  readonly files: FileIndex;
  readonly modules: ModuleResolver;
  private readonly langs = new Map<number, string>();
  private readonly symById = new Map<number, SymInfo | undefined>();
  private readonly moduleIds = new Map<number, number | undefined>();
  private readonly qualMemo = new Map<string, SymInfo | undefined>();
  private readonly namedMemo = new Map<string, SymInfo[]>();
  private readonly bindMemo = new Map<number, FileBindings>();
  private readonly localMemo = new Map<number, Map<string, string>>();
  private readonly exportMemo = new Map<number, { exported: string; local: string }[]>();

  constructor(private readonly graph: Graph) {
    const rows = graph.stmt<{ id: number; path: string; lang: string }, []>("SELECT id, path, lang FROM files").all();
    for (const r of rows) this.langs.set(r.id, r.lang);
    this.files = buildFileIndex(rows);
    this.modules = new ModuleResolver(graph.root, this.files);
  }

  /** Text of resolution inputs outside the indexed sources (tsconfig.json, go.mod). */
  static contextText(graph: Graph): string {
    const rows = graph.stmt<{ id: number; path: string }, []>("SELECT id, path FROM files").all();
    return ModuleResolver.contextText(graph.root, buildFileIndex(rows));
  }

  refsOfFile(fileId: number): RefRow[] {
    return this.graph.stmt<RefRow, [number]>("SELECT id, file_id, from_symbol_id, name, member_of, kind, line, import_source FROM refs WHERE file_id = ? AND from_symbol_id IS NOT NULL ORDER BY id").all(fileId);
  }

  refsOfSymbol(symbolId: number): RefRow[] {
    return this.graph.stmt<RefRow, [number]>("SELECT id, file_id, from_symbol_id, name, member_of, kind, line, import_source FROM refs WHERE from_symbol_id = ? ORDER BY id").all(symbolId);
  }

  /** Resolve refs (all from the same file) into deduplicated edges: one per (src, dst, kind). */
  resolve(refs: RefRow[]): EdgeOut[] {
    const merged = new Map<string, EdgeOut>();
    for (const ref of refs) {
      const kind = EDGE_KIND[ref.kind] ?? "references";
      for (const { dst, confidence } of this.resolveRef(ref)) {
        const key = `${ref.from_symbol_id}|${dst}|${kind}`;
        const have = merged.get(key);
        if (!have) merged.set(key, { src: ref.from_symbol_id, dst, kind, confidence, line: ref.line });
        else {
          if (confidence > have.confidence) have.confidence = confidence;
          if (ref.line < have.line) have.line = ref.line;
        }
      }
    }
    return [...merged.values()];
  }

  // ---- lookups ---------------------------------------------------------------------------

  private sym(id: number): SymInfo | undefined {
    if (this.symById.has(id)) return this.symById.get(id);
    const s = this.graph.stmt<SymInfo, [number]>(`SELECT ${SYM_COLS} FROM symbols WHERE id = ?`).get(id) ?? undefined;
    this.symById.set(id, s);
    return s;
  }

  private moduleOf(fileId: number): number | undefined {
    if (this.moduleIds.has(fileId)) return this.moduleIds.get(fileId);
    const r = this.graph.stmt<{ id: number }, [number]>("SELECT id FROM symbols WHERE file_id = ? AND kind = 'module'").get(fileId);
    this.moduleIds.set(fileId, r?.id);
    return r?.id;
  }

  private byQual(fileId: number, qualname: string): SymInfo | undefined {
    const key = `${fileId}\0${qualname}`;
    if (this.qualMemo.has(key)) return this.qualMemo.get(key);
    const rows = this.graph.stmt<SymInfo, [number, string]>(`SELECT ${SYM_COLS} FROM symbols WHERE file_id = ? AND qualname = ? ORDER BY start_byte LIMIT 1`).all(fileId, qualname);
    this.qualMemo.set(key, rows[0]);
    return rows[0];
  }

  private named(name: string): SymInfo[] {
    let r = this.namedMemo.get(name);
    if (!r) {
      r = this.graph.stmt<SymInfo, [string]>(`SELECT ${SYM_COLS} FROM symbols WHERE name = ? AND kind != 'module'`).all(name);
      this.namedMemo.set(name, r);
    }
    return r;
  }

  /** Declared types of the names bound in this scope, by scope symbol id. */
  private localsOf(scopeId: number): Map<string, string> {
    let m = this.localMemo.get(scopeId);
    if (m) return m;
    m = new Map();
    for (const r of this.graph.stmt<{ name: string; type_name: string }, [number]>("SELECT name, type_name FROM locals WHERE scope_id = ?").all(scopeId)) {
      if (!m.has(r.name)) m.set(r.name, r.type_name);
    }
    this.localMemo.set(scopeId, m);
    return m;
  }

  /**
   * The declared type of `name` as seen from `from`: its own scope first, then each enclosing one.
   * `b` inside `extractCsharp` is a `Builder` because the parameter says so.
   */
  private declaredType(from: SymInfo, name: string): string | undefined {
    for (let s: SymInfo | undefined = from, hops = 0; s && hops < 16; hops++) {
      const t = this.localsOf(s.id).get(name);
      if (t !== undefined) return t;
      s = s.parent_id === null ? undefined : this.sym(s.parent_id);
    }
    return undefined;
  }

  /**
   * Resolve a receiver's declared type name to a symbol: through this file's import bindings
   * first, then a declaration in this file, then a unique class-like symbol in the repo.
   * `undefined` means the type is not a node in the graph - it comes from a package, or is a
   * built-in - which is itself an answer: the member cannot be a symbol of ours either.
   */
  private typeSymbol(fileId: number, typeName: string): SymInfo | undefined {
    const b = this.bindingsOf(fileId).byLocal.get(typeName);
    if (b) {
      const id = this.followBinding(b, 0);
      return id === undefined ? undefined : this.sym(id);
    }
    const here = this.byQual(fileId, typeName);
    if (here) return here;
    const named = this.named(typeName).filter((c) => CLASS_KINDS.has(c.kind) && this.linkable(this.langs.get(fileId) ?? "", c.file_id));
    return named.length === 1 ? named[0] : undefined;
  }

  private exportsOf(fileId: number): { exported: string; local: string }[] {
    let r = this.exportMemo.get(fileId);
    if (!r) {
      r = this.graph.stmt<{ exported: string; local: string }, [number]>("SELECT exported, local FROM exports WHERE file_id = ?").all(fileId);
      this.exportMemo.set(fileId, r);
    }
    return r;
  }

  private bindingsOf(fileId: number): FileBindings {
    let b = this.bindMemo.get(fileId);
    if (b) return b;
    b = { byLocal: new Map(), stars: [] };
    const path = this.files.byId.get(fileId) ?? "";
    const lang = this.langs.get(fileId) ?? "";
    const rows = this.graph.stmt<{ source: string; imported: string; local: string | null; kind: string }, [number]>("SELECT source, imported, local, kind FROM imports WHERE file_id = ? ORDER BY id").all(fileId);
    for (const r of rows) {
      const bind: Binding = { ...r, targets: this.modules.resolve(path, lang, r.source) };
      if (r.local !== null) {
        if (!b.byLocal.has(r.local)) b.byLocal.set(r.local, bind);
      } else if ((r.imported === "*" && r.kind === "reexport") || (lang === "graphql" && r.local === null && (r.imported === "" || r.imported === "*"))) b.stars.push(bind);
    }
    this.bindMemo.set(fileId, b);
    return b;
  }

  /** The symbol a binding names in its source module, following re-exports. */
  private followBinding(b: Binding, depth: number): number | undefined {
    if (b.imported === "*") return b.targets.length > 0 ? this.moduleOf(b.targets[0]!) : undefined;
    for (const t of b.targets) {
      const r = this.lookupExport(t, b.imported, depth + 1);
      if (r !== undefined) return r;
    }
    return undefined;
  }

  /** Symbol id of what `fileId` exports as `name` (declared, `export { }`, re-exported), or undefined. */
  private lookupExport(fileId: number, name: string, depth = 0): number | undefined {
    if (depth > 8) return undefined;
    if (name === "*") return this.moduleOf(fileId);
    const lang = this.langs.get(fileId) ?? "";
    const strict = STRICT_EXPORT.has(lang);
    const bindings = this.bindingsOf(fileId);
    for (const e of this.exportsOf(fileId)) {
      if (e.exported !== name) continue;
      const s = this.byQual(fileId, e.local);
      if (s) return s.id;
      const b = bindings.byLocal.get(e.local);
      const r = b && this.followBinding(b, depth);
      if (r !== undefined) return r;
    }
    const declared = this.byQual(fileId, name);
    if (declared && (!strict || declared.exported)) return declared.id;
    const b = bindings.byLocal.get(name);
    if (b && (b.kind === "reexport" || lang === "python")) {
      const r = this.followBinding(b, depth);
      if (r !== undefined) return r;
    }
    for (const star of bindings.stars) {
      for (const t of star.targets) {
        const r = this.lookupExport(t, name, depth + 1);
        if (r !== undefined) return r;
      }
    }
    return undefined;
  }

  // ---- resolution ------------------------------------------------------------------------

  private resolveRef(ref: RefRow): { dst: number; confidence: number }[] {
    const from = this.sym(ref.from_symbol_id);
    if (!from) return [];
    const fileId = from.file_id;
    const path = this.files.byId.get(fileId) ?? "";
    const lang = this.langs.get(fileId) ?? "";
    const one = (dst: number | undefined, confidence: number) => (dst === undefined ? [] : [{ dst, confidence }]);

    if (ref.kind === "import") return this.resolveImport(ref, path, lang);

    const bindings = this.bindingsOf(fileId);
    const member = ref.member_of;
    /** Whether we know what the receiver is, and the file it came from: gates B and C below. */
    let receiverBound = false;
    let receiverFile: number | undefined;
    if (member === null) {
      // 1. import binding
      const b = bindings.byLocal.get(ref.name);
      if (b) {
        if (b.targets.length === 0) return [];
        const dst = this.followBinding(b, 0);
        if (dst !== undefined) return one(dst, CONFIDENCE.import);
      } else {
        if (lang === "graphql") {
          for (const star of bindings.stars) {
            for (const target of star.targets) {
              const dst = this.lookupExport(target, ref.name);
              if (dst !== undefined) return one(dst, CONFIDENCE.import);
            }
          }
        }
        // 2. same scope: the enclosing functions' own members, then the file, then the Go package
        const dst = this.sameScope(from, ref.name);
        if (dst !== undefined) return one(dst, CONFIDENCE.sameScope);
        if (lang === "go") {
          const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
          for (const id of this.files.dirs.get(dir) ?? []) {
            if (id === fileId) continue;
            const s = this.byQual(id, ref.name);
            if (s) return one(s.id, CONFIDENCE.sameScope);
          }
        }
      }
    } else if (SELF_RECEIVERS.has(member)) {
      const cls = this.enclosingClass(from);
      const s = cls && this.byQual(fileId, `${cls.qualname}.${ref.name}`);
      if (s) return one(s.id, CONFIDENCE.sameScope);
      // `this.foo()` that is not declared here is usually inherited from another file, so the
      // repo-wide rules still apply; we just know the receiver is not a built-in container.
      receiverBound = true;
    } else if (member !== UNKNOWN_RECEIVER && !member.includes(".")) {
      // 2b. The receiver's declared type, when the source says what it is (`b: Builder`).
      const declared = this.declaredType(from, member);
      if (declared !== undefined) {
        const type = this.typeSymbol(fileId, declared);
        if (type === undefined) return []; // the type is external: its members are not ours
        const m = this.byQual(type.file_id, `${type.qualname}.${ref.name}`);
        if (m) return one(m.id, CONFIDENCE.sameScope);
        // Known type, member not found here: it may be inherited, so fall through leniently.
      }
      const b = bindings.byLocal.get(member);
      if (b) {
        if (b.targets.length === 0) return [];
        if (b.imported === "*") {
          for (const t of b.targets) {
            const dst = this.lookupExport(t, ref.name);
            if (dst !== undefined) return one(dst, CONFIDENCE.import);
          }
          return [];
        }
        const cls = this.followBinding(b, 0);
        const c = cls === undefined ? undefined : this.sym(cls);
        const m = c && this.byQual(c.file_id, `${c.qualname}.${ref.name}`);
        if (m) return one(m.id, CONFIDENCE.sameScope);
        receiverBound = true;
        receiverFile = c?.file_id;
      } else {
        const m = this.byQual(fileId, `${member}.${ref.name}`);
        if (m) return one(m.id, CONFIDENCE.sameScope);
        // H: a global namespace that nothing in this file redefines owns its own members.
        if (GLOBAL_NAMESPACES.has(member) && this.byQual(fileId, member) === undefined) return [];
      }
    } else if (member !== UNKNOWN_RECEIVER) {
      // A dotted receiver (`graph.db.query`). If the root has a declared type, the member belongs
      // to whatever that type exposes - never to an unrelated repo symbol of the same name.
      const root = member.slice(0, member.indexOf("."));
      if (GLOBAL_NAMESPACES.has(root) && this.byQual(fileId, root) === undefined) return [];
      if (this.declaredType(from, root) !== undefined) return [];
    }

    // 3-4. name match across the repo, gated by docs/resolution-precision.md
    // C: a built-in method on a receiver we could not bind is the language's, not the repo's.
    if (member !== null && !receiverBound && isBuiltinMethod(lang, ref.name)) return [];
    // A: a name match may not cross into another language.
    // E: nor land on a local declared inside another function, which no other file can reach.
    let cands = this.named(ref.name).filter((c) => this.linkable(lang, c.file_id) && (c.file_id === fileId || this.reachable(c)));
    if (member !== null) cands = cands.filter((c) => c.id !== from.id);
    // G: a bare identifier cannot name a class member - there is no receiver to reach it through -
    // so for a bare ref this is a hard filter, not a preference. `{ start, end: i }` reads a local
    // named `start`; with no local symbol to find it must resolve to nothing, never to `X.start`.
    const prefer = cands.filter((c) => (member !== null) === c.qualname.includes("."));
    if (member === null) cands = prefer;
    else if (prefer.length > 0) cands = prefer;
    // B: a bound receiver points at a file; prefer that file's symbols over the whole repo.
    if (receiverFile !== undefined) {
      const own = cands.filter((c) => c.file_id === receiverFile);
      if (own.length > 0) cands = own;
    }
    // F: reading a property off a receiver we could not bind is a guess, not a unique match -
    // the name identifies the member of *some* type, and most receivers are built-in or come from
    // a package the graph does not hold. Calls keep rule 3 (docs/resolution-precision.md).
    const unique = member !== null && !receiverBound && ref.kind !== "call" ? CONFIDENCE.ambiguous : CONFIDENCE.unique;
    if (cands.length === 1) return one(cands[0]!.id, unique);
    if (cands.length >= 2 && cands.length <= MAX_AMBIGUOUS) return cands.map((c) => ({ dst: c.id, confidence: CONFIDENCE.ambiguous }));
    return [];
  }

  private resolveImport(ref: RefRow, path: string, lang: string): { dst: number; confidence: number }[] {
    const targets = this.modules.resolve(path, lang, ref.import_source ?? "");
    const out: { dst: number; confidence: number }[] = [];
    for (const t of targets) {
      let dst = ref.name === "*" || ref.name === "" ? this.moduleOf(t) : this.lookupExport(t, ref.name);
      if (dst === undefined && lang === "python" && ref.name !== "*") {
        // `from . import models`: the name may be a submodule.
        const src = ref.import_source ?? "";
        const sub = this.modules.resolve(path, lang, src.endsWith(".") ? `${src}${ref.name}` : `${src}.${ref.name}`);
        if (sub[0] !== undefined) dst = this.moduleOf(sub[0]);
      }
      dst ??= this.moduleOf(t);
      if (dst !== undefined) out.push({ dst, confidence: CONFIDENCE.import });
    }
    return out;
  }

  /** A definition of `name` visible from `from`: nested in it or an enclosing function, else top level. */
  private sameScope(from: SymInfo, name: string): number | undefined {
    const parts = from.qualname === "" ? [] : from.qualname.split(".");
    for (let n = parts.length; n >= 0; n--) {
      const scope = parts.slice(0, n).join(".");
      if (n > 0) {
        const s = this.byQual(from.file_id, scope);
        if (!s || !SCOPE_KINDS.has(s.kind)) continue; // class bodies are not lexical scopes
      }
      const found = this.byQual(from.file_id, scope === "" ? name : `${scope}.${name}`);
      if (found) return found.id;
    }
    return undefined;
  }

  /**
   * Whether a name match may link a ref in `fromLang` to a symbol in this file: the same language,
   * or the same real code family (`ecma` spans ts/tsx/js). The `relative` family is a grab-bag of
   * unrelated data formats, so it demands an exact match - a TS `body` is not a CSS `body`.
   */
  private linkable(fromLang: string, toFileId: number): boolean {
    const toLang = this.langs.get(toFileId) ?? "";
    if (fromLang === toLang) return true;
    const family = languageMeta(fromLang)?.resolver;
    return family !== undefined && family !== "relative" && family === languageMeta(toLang)?.resolver;
  }

  /**
   * Whether a name match may land on this symbol at all: a symbol declared inside a function body
   * is a local, and no ref in another file can be naming it (docs/resolution-precision.md gate E).
   * Class and object members stay reachable - only function scopes hide their contents.
   */
  private reachable(s: SymInfo): boolean {
    for (let parent = s.parent_id, hops = 0; parent !== null && hops < 16; hops++) {
      const p = this.sym(parent);
      if (!p) break;
      if (FUNCTION_KINDS.has(p.kind)) return false;
      parent = p.parent_id;
    }
    return true;
  }

  private enclosingClass(from: SymInfo): SymInfo | undefined {
    const parts = from.qualname.split(".");
    for (let n = parts.length; n >= 1; n--) {
      const s = this.byQual(from.file_id, parts.slice(0, n).join("."));
      if (s && CLASS_KINDS.has(s.kind)) return s;
    }
    return undefined;
  }
}

function isBuiltinMethod(lang: string, name: string): boolean {
  const family = languageMeta(lang)?.resolver;
  return family !== undefined && (BUILTIN_METHODS[family]?.has(name) ?? false);
}
