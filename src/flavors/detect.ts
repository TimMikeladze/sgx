import { readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { FLAVOR_DEFINITIONS, type FlavorDefinition } from "./registry.ts";
import type { DetectedFlavor, DetectedPackage, FlavorContext, FlavorEvidence, FlavorEvidenceKind, FlavorId, FlavorScan } from "./types.ts";

interface PackageInfo {
  root: string;
  manifestPath: string | null;
  name: string | null;
}

interface Dependency {
  name: string;
  version: string | null;
  source: string;
}

interface Candidate extends FlavorEvidence {
  id: FlavorId;
  version?: string | null;
  trait?: string;
}

const MANIFEST_NAMES = new Set(["package.json", "pyproject.toml", "requirements.txt", "setup.py", "Cargo.toml", "go.mod", "pom.xml"]);
const MANIFEST_PRIORITY = ["package.json", "pyproject.toml", "requirements.txt", "setup.py", "Cargo.toml", "go.mod", "pom.xml"];

function cleanPath(path: string): string {
  const p = path.replaceAll("\\", "/").replace(/^\.\//, "");
  return p === "" ? "." : p;
}

function packageDir(path: string): string {
  const dir = posix.dirname(path);
  return dir === "." ? "." : dir;
}

function safeRead(root: string, path: string): string {
  if (path.startsWith("../") || path.includes("/../")) return "";
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return "";
  }
}

function packageJson(source: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(source);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function workspacePatterns(json: Record<string, unknown> | null): string[] {
  const raw = json?.workspaces;
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { packages?: unknown }).packages) ? (raw as { packages: unknown[] }).packages : [];
  return list.filter((x): x is string => typeof x === "string").map(cleanPath);
}

function lexical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function globExpression(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        source += ".*";
        i++;
      } else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else if (char === "{" && pattern.indexOf("}", i + 1) >= 0) {
      const end = pattern.indexOf("}", i + 1);
      const choices = pattern.slice(i + 1, end).split(",").map((choice) => choice.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      source += `(?:${choices.join("|")})`;
      i = end;
    } else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source.replace(/\/$/, "")}$`);
}

function workspaceRoots(declaringRoot: string, patterns: readonly string[], paths: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const path of paths) {
    let dir = packageDir(path);
    while (dir !== ".") {
      dirs.add(dir);
      dir = packageDir(dir);
    }
  }
  const rules = patterns.map((raw) => {
    const exclude = raw.startsWith("!");
    return { exclude, expression: globExpression(cleanPath(exclude ? raw.slice(1) : raw)) };
  });
  return [...dirs].filter((dir) => {
    if (declaringRoot !== "." && dir !== declaringRoot && !dir.startsWith(`${declaringRoot}/`)) return false;
    const rel = declaringRoot === "." ? dir : dir === declaringRoot ? "." : dir.slice(declaringRoot.length + 1);
    let included = false;
    for (const rule of rules) if (rule.expression.test(rel)) included = !rule.exclude;
    return included;
  });
}

function discoverPackages(ctx: FlavorContext): PackageInfo[] {
  const paths = [...new Set(ctx.files.map((f) => cleanPath(f.path)))].sort(lexical);
  const roots = new Set<string>(["."]);
  const manifests = new Map<string, string[]>();
  for (const path of paths) {
    const base = posix.basename(path);
    if (!MANIFEST_NAMES.has(base) && !base.endsWith(".csproj")) continue;
    const root = packageDir(path);
    roots.add(root);
    const list = manifests.get(root);
    if (list) list.push(path);
    else manifests.set(root, [path]);
    if (base === "package.json") {
      const json = packageJson(safeRead(ctx.root, path));
      for (const matched of workspaceRoots(root, workspacePatterns(json), paths)) roots.add(matched);
    }
  }
  return [...roots].sort(lexical).map((root): PackageInfo => {
    const choices = (manifests.get(root) ?? []).sort((a, b) => {
      const ai = MANIFEST_PRIORITY.indexOf(posix.basename(a));
      const bi = MANIFEST_PRIORITY.indexOf(posix.basename(b));
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || lexical(a, b);
    });
    const manifestPath = choices[0] ?? null;
    let name: string | null = null;
    const pkg = choices.find((p) => posix.basename(p) === "package.json");
    if (pkg) {
      const value = packageJson(safeRead(ctx.root, pkg))?.name;
      if (typeof value === "string") name = value;
    }
    return { root, manifestPath, name };
  });
}

function owns(root: string, path: string): boolean {
  return root === "." || path === root || path.startsWith(`${root}/`);
}

function owner(packages: readonly PackageInfo[], path: string): PackageInfo {
  return packages.filter((p) => owns(p.root, path)).sort((a, b) => b.root.length - a.root.length || lexical(a.root, b.root))[0]!;
}

function depName(name: string): string {
  return name.trim().toLowerCase().replaceAll("_", "-");
}

function parseRequirement(line: string): { name: string; version: string | null } | null {
  const clean = line.replace(/\s+#.*$/, "").trim();
  if (!clean || clean.startsWith("-") || clean.startsWith("#")) return null;
  const m = /^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*(?:(?:===|==|~=|>=|<=|>|<)\s*([^;\s]+))?/.exec(clean);
  return m ? { name: depName(m[1]!), version: m[2] ?? null } : null;
}

function pyprojectDependencies(source: string): { name: string; version: string | null }[] {
  const out: { name: string; version: string | null }[] = [];
  let document: Record<string, unknown>;
  try {
    const parsed: unknown = Bun.TOML.parse(source);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    document = parsed as Record<string, unknown>;
  } catch {
    return out;
  }
  const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const project = record(document.project);
  const addPep = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const item of value) if (typeof item === "string") {
      const dependency = parseRequirement(item);
      if (dependency) out.push(dependency);
    }
  };
  addPep(project?.dependencies);
  for (const value of Object.values(record(project?.["optional-dependencies"]) ?? {})) addPep(value);

  const poetry = record(record(document.tool)?.poetry);
  const addPoetry = (value: unknown) => {
    for (const [name, raw] of Object.entries(record(value) ?? {})) {
      if (depName(name) === "python") continue;
      const version = typeof raw === "string" ? raw : typeof record(raw)?.version === "string" ? record(raw)!.version as string : null;
      out.push({ name: depName(name), version });
    }
  };
  addPoetry(poetry?.dependencies);
  for (const group of Object.values(record(poetry?.group) ?? {})) addPoetry(record(group)?.dependencies);
  return out;
}

function dependencies(ctx: FlavorContext, packages: readonly PackageInfo[]): Map<string, Dependency[]> {
  const out = new Map(packages.map((p) => [p.root, [] as Dependency[]]));
  for (const f of ctx.files) {
    const path = cleanPath(f.path);
    const base = posix.basename(path);
    const pkg = owner(packages, path);
    const source = safeRead(ctx.root, path);
    if (base === "package.json") {
      const json = packageJson(source);
      for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        const group = json?.[key];
        if (!group || typeof group !== "object" || Array.isArray(group)) continue;
        for (const [name, version] of Object.entries(group)) if (typeof version === "string") out.get(pkg.root)!.push({ name: depName(name), version, source: path });
      }
    } else if (base === "requirements.txt") {
      for (const line of source.split(/\r?\n/)) {
        const dep = parseRequirement(line);
        if (dep) out.get(pkg.root)!.push({ ...dep, source: path });
      }
    } else if (base === "pyproject.toml") {
      for (const dep of pyprojectDependencies(source)) out.get(pkg.root)!.push({ ...dep, source: path });
    }
  }
  return out;
}

function sourceMatches(actual: string, expected: string): boolean {
  return actual === expected || actual.startsWith(`${expected}/`);
}

function relative(root: string, path: string): string {
  return root === "." ? path : path.slice(root.length + 1);
}

function collect(ctx: FlavorContext, packages: readonly PackageInfo[], defs: readonly FlavorDefinition[]): Map<string, Candidate[]> {
  const out = new Map(packages.map((p) => [p.root, [] as Candidate[]]));
  const deps = dependencies(ctx, packages);
  for (const pkg of packages) {
    for (const def of defs) {
      for (const rule of def.dependencies ?? []) {
        for (const dep of deps.get(pkg.root) ?? []) {
          if (!rule.names.some((name) => sourceMatches(dep.name, depName(name)))) continue;
          out.get(pkg.root)!.push({ id: def.id, kind: "dependency", source: dep.source, detail: `dependency: ${dep.name}${dep.version ? `@${dep.version}` : ""}`, weight: 0.8, version: dep.version, trait: rule.trait });
        }
      }
    }
  }
  for (const f of ctx.files) {
    const path = cleanPath(f.path);
    const pkg = owner(packages, path);
    const rel = relative(pkg.root, path);
    let source: string | undefined;
    for (const def of defs) {
      for (const rule of def.files ?? []) {
        rule.path.lastIndex = 0;
        if (!rule.path.test(rel)) continue;
        if (rule.content) {
          if (ctx.matchesContent) {
            if (!ctx.matchesContent(path, rule.content)) continue;
          } else {
            source ??= safeRead(ctx.root, path).slice(0, 256_000);
            rule.content.lastIndex = 0;
            if (!rule.content.test(source)) continue;
          }
        }
        out.get(pkg.root)!.push({ id: def.id, kind: rule.kind, source: path, detail: rule.detail, weight: rule.weight, trait: rule.trait });
      }
    }
  }
  for (const imp of ctx.imports) {
    const path = cleanPath(imp.path);
    const pkg = owner(packages, path);
    for (const def of defs) {
      for (const rule of def.imports ?? []) {
        if (!rule.sources.some((source) => sourceMatches(imp.source, source))) continue;
        out.get(pkg.root)!.push({ id: def.id, kind: "import", source: path, detail: `import: ${imp.source}`, weight: 0.35, trait: rule.trait });
      }
    }
  }
  return out;
}

const evidenceOrder: Record<FlavorEvidenceKind, number> = { dependency: 0, config: 1, convention: 2, import: 3, syntax: 4 };

function activate(def: FlavorDefinition, candidates: readonly Candidate[]): DetectedFlavor | null {
  const relevant = candidates.filter((e) => e.id === def.id);
  const byKind = new Map<FlavorEvidenceKind, number>();
  for (const e of relevant) byKind.set(e.kind, Math.max(byKind.get(e.kind) ?? 0, e.weight));
  const confidence = Math.min(1, [...byKind.values()].reduce((sum, n) => sum + n, 0));
  if (confidence < 0.7) return null;
  const evidence = relevant
    .map(({ kind, source, detail, weight }) => ({ kind, source, detail, weight }))
    .filter((e, i, all) => all.findIndex((x) => x.kind === e.kind && x.source === e.source && x.detail === e.detail) === i)
    .sort((a, b) => evidenceOrder[a.kind] - evidenceOrder[b.kind] || lexical(a.source, b.source) || lexical(a.detail, b.detail));
  const version = relevant.filter((e) => e.version).sort((a, b) => lexical(a.source, b.source))[0]?.version ?? null;
  const traits = [...new Set(relevant.map((e) => e.trait).filter((x): x is string => !!x))].sort(lexical);
  return { id: def.id, label: def.label, version, confidence: Math.round(confidence * 100) / 100, traits, evidence };
}

/** Detect package-scoped ecosystem flavors from a static file/import inventory. */
export function detectFlavors(context: FlavorContext): FlavorScan {
  const ctx: FlavorContext = {
    root: context.root,
    matchesContent: context.matchesContent,
    files: context.files.map((f) => ({ ...f, path: cleanPath(f.path) })).sort((a, b) => lexical(a.path, b.path)),
    imports: context.imports.map((i) => ({ ...i, path: cleanPath(i.path) })).sort((a, b) => lexical(a.path, b.path) || lexical(a.source, b.source)),
  };
  const packages = discoverPackages(ctx);
  const candidates = collect(ctx, packages, FLAVOR_DEFINITIONS);
  return {
    packages: packages.map((pkg): DetectedPackage => ({
      ...pkg,
      flavors: FLAVOR_DEFINITIONS.map((def) => activate(def, candidates.get(pkg.root) ?? [])).filter((x): x is DetectedFlavor => x !== null).sort((a, b) => lexical(a.id, b.id)),
    })),
  };
}
