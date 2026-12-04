import { readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { languageMeta, type ResolverFamily } from "../parse/language-meta.ts";

/** What module resolution needs to know about the file set. */
export interface FileIndex {
  /** repo-relative path -> file id */
  paths: Map<string, number>;
  byId: Map<number, string>;
  /** directory ("" for the root) -> file ids of files directly inside it */
  dirs: Map<string, number[]>;
}

export function buildFileIndex(files: { id: number; path: string }[]): FileIndex {
  const paths = new Map<string, number>();
  const byId = new Map<number, string>();
  const dirs = new Map<string, number[]>();
  for (const f of files) {
    paths.set(f.path, f.id);
    byId.set(f.id, f.path);
    const i = f.path.lastIndexOf("/");
    const d = i < 0 ? "" : f.path.slice(0, i);
    const list = dirs.get(d);
    if (list) list.push(f.id);
    else dirs.set(d, [f.id]);
  }
  return { paths, byId, dirs };
}

/** Strip comments and trailing commas so tsconfig.json parses as JSON. */
function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

interface TsConfig {
  /** Directory of the tsconfig.json, repo-relative ("" for the root). */
  dir: string;
  /** Repo-relative base for `paths` and bare specifiers, when set. */
  baseUrl: string | null;
  paths: { prefix: string; suffix: string; wildcard: boolean; targets: string[] }[];
}

const TS_EXTS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const JS_TO_TS: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/**
 * Maps import specifiers to repo files: TypeScript/JavaScript (relative paths, index files,
 * extensions, tsconfig `paths`/`baseUrl`), Python (package-relative and repo-absolute) and
 * Go (`go.mod` module prefix -> package directory). Built once per index batch.
 */
export class ModuleResolver {
  private tsconfigs = new Map<string, TsConfig>();
  private goMods: { dir: string; module: string }[] = [];
  private cargoRoots: string[] = [];
  /** Workspace crates by the name `use` spells them with (`dux-lake` is `dux_lake`), to their root. */
  private crates = new Map<string, string>();
  private memo = new Map<string, number[]>();

  /** True when a tsconfig maps bare specifiers (`paths` or `baseUrl`) to repo files. */
  get hasAliases(): boolean {
    for (const c of this.tsconfigs.values()) if (c.baseUrl !== null || c.paths.length > 0) return true;
    return false;
  }

  constructor(private readonly root: string, private readonly index: FileIndex) {
    for (const path of index.paths.keys()) {
      const base = path.slice(path.lastIndexOf("/") + 1);
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      if (base === "tsconfig.json") this.loadTsConfig(path, dir);
      else if (base === "go.mod") this.loadGoMod(path, dir);
      else if (base === "Cargo.toml") this.loadCargo(path, dir);
    }
    this.goMods.sort((a, b) => b.dir.length - a.dir.length);
    this.cargoRoots.sort((a, b) => b.length - a.length);
  }

  /** Text of tsconfig.json and go.mod files: hashed so a change forces re-resolution. */
  static contextText(root: string, index: FileIndex): string {
    let s = "";
    for (const path of [...index.paths.keys()].sort()) {
      const base = path.slice(path.lastIndexOf("/") + 1);
      if (base !== "tsconfig.json" && base !== "go.mod" && base !== "Cargo.toml") continue;
      try {
        s += `${path}\0${readFileSync(join(root, path), "utf8")}\0`;
      } catch {
        // unreadable: contributes nothing
      }
    }
    return s;
  }

  private loadTsConfig(path: string, dir: string): void {
    try {
      const raw = parseJsonc(readFileSync(join(this.root, path), "utf8")) as { compilerOptions?: Record<string, unknown> };
      const co = raw.compilerOptions ?? {};
      const baseUrl = typeof co.baseUrl === "string" ? posix.normalize(posix.join(dir, co.baseUrl)).replace(/^\.$/, "") : null;
      const paths: TsConfig["paths"] = [];
      const p = co.paths as Record<string, string[]> | undefined;
      if (p && typeof p === "object") {
        for (const [pattern, targets] of Object.entries(p)) {
          const star = pattern.indexOf("*");
          paths.push({
            prefix: star < 0 ? pattern : pattern.slice(0, star),
            suffix: star < 0 ? "" : pattern.slice(star + 1),
            wildcard: star >= 0,
            targets: Array.isArray(targets) ? targets.filter((t) => typeof t === "string") : [],
          });
        }
        paths.sort((a, b) => b.prefix.length - a.prefix.length);
      }
      this.tsconfigs.set(dir, { dir, baseUrl, paths });
    } catch {
      // malformed tsconfig: ignored
    }
  }

  private loadCargo(path: string, dir: string): void {
    this.cargoRoots.push(dir);
    try {
      const pkg = /^\s*\[package\]([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/m.exec(readFileSync(join(this.root, path), "utf8"))?.[1] ?? "";
      const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(pkg)?.[1];
      if (name && !this.crates.has(name.replaceAll("-", "_"))) this.crates.set(name.replaceAll("-", "_"), dir);
    } catch {
      // unreadable Cargo.toml: the crate still counts as a root, just not by name
    }
  }

  /** The Cargo root (the directory of the nearest Cargo.toml) a Rust file belongs to. */
  rustCrate(path: string): string | undefined {
    return this.cargoRoots.find((root) => root === "" || path.startsWith(`${root}/`));
  }

  private loadGoMod(path: string, dir: string): void {
    try {
      const m = /^\s*module\s+(\S+)/m.exec(readFileSync(join(this.root, path), "utf8"));
      if (m) this.goMods.push({ dir, module: m[1]!.replace(/^"|"$/g, "") });
    } catch {
      // unreadable go.mod: ignored
    }
  }

  private tsconfigFor(fromDir: string): TsConfig | undefined {
    for (let d = fromDir; ; d = d.includes("/") ? d.slice(0, d.lastIndexOf("/")) : "") {
      const c = this.tsconfigs.get(d);
      if (c) return c;
      if (d === "") return undefined;
    }
  }

  /** Files an import specifier written in `fromPath` refers to (empty when external or unknown). */
  resolve(fromPath: string, lang: string, source: string): number[] {
    const family: ResolverFamily = languageMeta(lang)?.resolver ?? "ecma";
    const key = `${family}\0${family === "go" ? "" : fromPath}\0${source}`;
    const hit = this.memo.get(key);
    if (hit) return hit;
    let out: number[] = [];
    if (family === "python") out = this.python(fromPath, source);
    else if (family === "go") out = this.go(source);
    else if (family === "rust") out = this.rust(fromPath, source);
    else if (family === "dotnet") out = this.dotnet(source);
    else if (family === "java") out = this.java(source);
    else if (family === "php") out = this.php(source);
    else if (family === "ruby") out = this.ruby(fromPath, source);
    else if (family === "lua") out = this.lua(fromPath, source);
    else if (family === "relative") out = this.relative(fromPath, source);
    else out = this.ecma(fromPath, source);
    this.memo.set(key, out);
    return out;
  }

  private file(path: string): number | undefined {
    return this.index.paths.get(path);
  }

  private ecmaStem(stem: string): number | undefined {
    stem = posix.normalize(stem);
    const exact = this.file(stem);
    if (exact !== undefined) return exact;
    const dot = stem.lastIndexOf(".");
    const ext = dot > stem.lastIndexOf("/") ? stem.slice(dot) : "";
    for (const alt of JS_TO_TS[ext] ?? []) {
      const f = this.file(stem.slice(0, -ext.length) + alt);
      if (f !== undefined) return f;
    }
    for (const e of TS_EXTS) {
      const f = this.file(stem + e);
      if (f !== undefined) return f;
    }
    for (const e of TS_EXTS) {
      const f = this.file(`${stem}/index${e}`);
      if (f !== undefined) return f;
    }
    return undefined;
  }

  private ecma(fromPath: string, source: string): number[] {
    const fromDir = dirname(fromPath) === "." ? "" : dirname(fromPath);
    let f: number | undefined;
    if (source.startsWith(".")) f = this.ecmaStem(posix.join(fromDir, source));
    else if (source.startsWith("/")) f = this.ecmaStem(source.slice(1));
    else {
      const cfg = this.tsconfigFor(fromDir);
      if (cfg) {
        for (const p of cfg.paths) {
          if (p.wildcard ? !(source.startsWith(p.prefix) && source.endsWith(p.suffix) && source.length >= p.prefix.length + p.suffix.length) : source !== p.prefix) continue;
          const mid = p.wildcard ? source.slice(p.prefix.length, source.length - p.suffix.length) : "";
          for (const t of p.targets) {
            f = this.ecmaStem(posix.join(cfg.baseUrl ?? cfg.dir, t.replace("*", mid)));
            if (f !== undefined) break;
          }
          if (f !== undefined) break;
        }
        if (f === undefined && cfg.baseUrl !== null) f = this.ecmaStem(posix.join(cfg.baseUrl, source));
      }
    }
    return f === undefined ? [] : [f];
  }

  private python(fromPath: string, source: string): number[] {
    const fromDir = dirname(fromPath) === "." ? "" : dirname(fromPath);
    const module = (base: string, dotted: string): number | undefined => {
      const rel = dotted ? dotted.split(".").join("/") : "";
      const stem = posix.join(base, rel);
      return this.file(stem ? `${stem}.py` : "") ?? this.file(stem ? `${stem}/__init__.py` : "__init__.py") ?? this.file(stem ? `${stem}.pyi` : "");
    };
    const dots = /^\.+/.exec(source)?.[0].length ?? 0;
    let f: number | undefined;
    if (dots > 0) {
      let base = fromDir;
      for (let i = 1; i < dots; i++) base = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "";
      f = module(base, source.slice(dots));
    } else {
      // Repo-absolute first, then relative to each ancestor of the importing file (a `py/` source root).
      f = module("", source);
      for (let d = fromDir; f === undefined && d !== ""; d = d.includes("/") ? d.slice(0, d.lastIndexOf("/")) : "") f = module(d, source);
    }
    return f === undefined ? [] : [f];
  }

  private go(source: string): number[] {
    for (const m of this.goMods) {
      if (source !== m.module && !source.startsWith(`${m.module}/`)) continue;
      const dir = posix.join(m.dir, source.slice(m.module.length + 1));
      const key = dir === "." ? "" : dir;
      return (this.index.dirs.get(key) ?? []).filter((id) => {
        const p = this.index.byId.get(id)!;
        return p.endsWith(".go") && !p.endsWith("_test.go");
      });
    }
    return [];
  }

  private rust(fromPath: string, source: string): number[] {
    const crate = this.cargoRoots.find((root) => root === "" || fromPath.startsWith(`${root}/`));
    const crateSrc = posix.join(crate ?? "", "src");
    const physicalDir = posix.dirname(fromPath) === "." ? "" : posix.dirname(fromPath);
    const file = posix.basename(fromPath);
    const logicalDir = file === "lib.rs" || file === "main.rs" || file === "mod.rs"
      ? physicalDir
      : posix.join(physicalDir, file.replace(/\.rs$/, ""));
    let base = logicalDir;
    let rest = source.replace(/^::/, "");
    const anchored = /^(?:crate|self|super)(?:::|$)/.test(rest);
    if (rest === "crate" || rest.startsWith("crate::")) {
      base = crateSrc;
      rest = rest.slice("crate".length).replace(/^::/, "");
    } else if (rest === "self" || rest.startsWith("self::")) {
      rest = rest.slice("self".length).replace(/^::/, "");
    } else {
      while (rest === "super" || rest.startsWith("super::")) {
        base = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "";
        rest = rest.slice("super".length).replace(/^::/, "");
      }
    }
    const stem = posix.normalize(posix.join(base, rest.replaceAll("::", "/")));
    const candidates = rest === "" && source.replace(/^::/, "") === "crate"
      ? [`${crateSrc}/lib.rs`, `${crateSrc}/main.rs`]
      : [`${stem}.rs`, `${stem}/mod.rs`, stem];
    for (const path of candidates) {
      const id = this.file(path);
      if (id !== undefined) return [id];
    }
    // A simple `use crate::module::Item` names an item in its final segment;
    // retry the containing module after attempting the full path.
    const split = rest.lastIndexOf("::");
    if (split > 0) {
      const parent = posix.normalize(posix.join(base, rest.slice(0, split).replaceAll("::", "/")));
      for (const path of [`${parent}.rs`, `${parent}/mod.rs`, parent]) {
        const id = this.file(path);
        if (id !== undefined) return [id];
      }
    } else if (anchored && rest !== "") {
      // `crate::Lake`, `super::Lake`: an item of the module the path starts from.
      const own = base === crateSrc ? [`${crateSrc}/lib.rs`, `${crateSrc}/main.rs`] : [`${base}.rs`, `${base}/mod.rs`];
      for (const path of own) {
        const id = this.file(path);
        if (id !== undefined) return [id];
      }
    }
    // `dux_lake::Lake`: another crate of this workspace, read as `crate::Lake` from inside it.
    const head = rest.split("::")[0]!;
    const other = anchored ? undefined : this.crates.get(head);
    // Integration tests and examples (`crates/x/tests/it.rs`) name their own crate this way too.
    if (other !== undefined) {
      const tail = rest.slice(head.length).replace(/^::/, "");
      return this.rust(posix.join(other, "src", "lib.rs"), tail ? `crate::${tail}` : "crate");
    }
    return [];
  }

  private bySuffix(suffix: string): number[] {
    const exact = this.file(suffix);
    if (exact !== undefined) return [exact];
    const matched: number[] = [];
    for (const [path, id] of this.index.paths) if (path.endsWith(`/${suffix}`)) matched.push(id);
    return matched.sort((a, b) => (this.index.byId.get(a) ?? "").localeCompare(this.index.byId.get(b) ?? ""));
  }

  private dotnet(source: string): number[] {
    const stem = source.replaceAll(".", "/");
    const file = this.bySuffix(`${stem}.cs`);
    if (file.length) return file;
    const dir = `/${stem}/`;
    return [...this.index.paths].filter(([path]) => path.endsWith(".cs") && (`/${path}`).includes(dir)).map(([, id]) => id);
  }

  private java(source: string): number[] {
    return this.bySuffix(`${source.replaceAll(".", "/")}.java`);
  }

  private php(source: string): number[] {
    return this.bySuffix(`${source.replace(/^\\+/, "").replaceAll("\\", "/")}.php`);
  }

  private ruby(fromPath: string, source: string): number[] {
    const fromDir = dirname(fromPath) === "." ? "" : dirname(fromPath);
    const stem = posix.normalize(posix.join(fromDir, source));
    for (const path of [`${stem}.rb`, `${stem}/init.rb`, `${source}.rb`]) {
      const id = this.file(path);
      if (id !== undefined) return [id];
    }
    return [];
  }

  private relative(fromPath: string, source: string): number[] {
    const clean = source.replace(/[?#].*$/, "");
    const fromDir = dirname(fromPath) === "." ? "" : dirname(fromPath);
    const path = clean.startsWith("/") ? clean.slice(1) : posix.normalize(posix.join(fromDir, clean));
    const id = this.file(path);
    return id === undefined ? [] : [id];
  }

  private lua(fromPath: string, source: string): number[] {
    const fromDir = dirname(fromPath) === "." ? "" : dirname(fromPath);
    const rel = source.replaceAll(".", "/");
    for (const stem of [posix.join(fromDir, rel), rel]) {
      for (const path of [`${stem}.lua`, `${stem}/init.lua`]) {
        const id = this.file(path);
        if (id !== undefined) return [id];
      }
    }
    return [];
  }
}
