import type { Graph } from "../db/graph.ts";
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
const STRICT_EXPORT = new Set(["typescript", "tsx", "javascript", "rust", "csharp", "java"]);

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
    } else if (!member.includes(".")) {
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
      } else {
        const m = this.byQual(fileId, `${member}.${ref.name}`);
        if (m) return one(m.id, CONFIDENCE.sameScope);
      }
    }

    // 3-4. name match across the repo
    let cands = this.named(ref.name);
    if (member !== null) cands = cands.filter((c) => c.id !== from.id);
    const prefer = cands.filter((c) => (member !== null) === c.qualname.includes("."));
    if (prefer.length > 0) cands = prefer;
    if (cands.length === 1) return one(cands[0]!.id, CONFIDENCE.unique);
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

  private enclosingClass(from: SymInfo): SymInfo | undefined {
    const parts = from.qualname.split(".");
    for (let n = parts.length; n >= 1; n--) {
      const s = this.byQual(from.file_id, parts.slice(0, n).join("."));
      if (s && CLASS_KINDS.has(s.kind)) return s;
    }
    return undefined;
  }
}
