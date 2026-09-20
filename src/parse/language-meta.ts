import type { LangId } from "./types.ts";

export type ResolverFamily = "ecma" | "python" | "go" | "rust" | "dotnet" | "java" | "php" | "ruby" | "lua" | "relative";
export type ExportPolicy = "explicit" | "public" | "all";
export type OutlineStyle = "braces" | "indent" | "sections" | "data";

export interface LanguageMeta {
  id: LangId;
  label: string;
  shortLabel: string;
  extensions: readonly string[];
  resolver: ResolverFamily;
  exportPolicy: ExportPolicy;
  outlineStyle: OutlineStyle;
}

export const LANGUAGE_META: Record<LangId, LanguageMeta> = {
  typescript: { id: "typescript", label: "TypeScript", shortLabel: "TS", extensions: [".ts", ".mts", ".cts"], resolver: "ecma", exportPolicy: "explicit", outlineStyle: "braces" },
  tsx: { id: "tsx", label: "TSX", shortLabel: "TSX", extensions: [".tsx"], resolver: "ecma", exportPolicy: "explicit", outlineStyle: "braces" },
  javascript: { id: "javascript", label: "JavaScript", shortLabel: "JS", extensions: [".js", ".mjs", ".cjs", ".jsx"], resolver: "ecma", exportPolicy: "explicit", outlineStyle: "braces" },
  python: { id: "python", label: "Python", shortLabel: "Py", extensions: [".py", ".pyi"], resolver: "python", exportPolicy: "all", outlineStyle: "indent" },
  go: { id: "go", label: "Go", shortLabel: "Go", extensions: [".go"], resolver: "go", exportPolicy: "public", outlineStyle: "braces" },
  rust: { id: "rust", label: "Rust", shortLabel: "Rust", extensions: [".rs"], resolver: "rust", exportPolicy: "public", outlineStyle: "braces" },
  csharp: { id: "csharp", label: "C#", shortLabel: "C#", extensions: [".cs"], resolver: "dotnet", exportPolicy: "explicit", outlineStyle: "braces" },
  java: { id: "java", label: "Java", shortLabel: "Java", extensions: [".java"], resolver: "java", exportPolicy: "explicit", outlineStyle: "braces" },
  php: { id: "php", label: "PHP", shortLabel: "PHP", extensions: [".php", ".phtml"], resolver: "php", exportPolicy: "all", outlineStyle: "braces" },
  ruby: { id: "ruby", label: "Ruby", shortLabel: "Rb", extensions: [".rb", ".rake"], resolver: "ruby", exportPolicy: "all", outlineStyle: "indent" },
  lua: { id: "lua", label: "Lua", shortLabel: "Lua", extensions: [".lua"], resolver: "lua", exportPolicy: "all", outlineStyle: "indent" },
  sql: { id: "sql", label: "SQL", shortLabel: "SQL", extensions: [".sql", ".ddl", ".psql"], resolver: "relative", exportPolicy: "all", outlineStyle: "sections" },
  racket: { id: "racket", label: "Racket", shortLabel: "Rkt", extensions: [".rkt", ".rktl", ".scrbl"], resolver: "relative", exportPolicy: "explicit", outlineStyle: "sections" },
  json: { id: "json", label: "JSON", shortLabel: "JSON", extensions: [".json", ".jsonc"], resolver: "relative", exportPolicy: "all", outlineStyle: "data" },
  yaml: { id: "yaml", label: "YAML", shortLabel: "YAML", extensions: [".yaml", ".yml"], resolver: "relative", exportPolicy: "all", outlineStyle: "data" },
  markdown: { id: "markdown", label: "Markdown", shortLabel: "MD", extensions: [".md", ".markdown"], resolver: "relative", exportPolicy: "all", outlineStyle: "sections" },
  html: { id: "html", label: "HTML/HTMX", shortLabel: "HTML", extensions: [".html", ".htm"], resolver: "relative", exportPolicy: "all", outlineStyle: "sections" },
  css: { id: "css", label: "CSS", shortLabel: "CSS", extensions: [".css"], resolver: "relative", exportPolicy: "all", outlineStyle: "braces" },
  graphql: { id: "graphql", label: "GraphQL", shortLabel: "GQL", extensions: [".graphql", ".gql"], resolver: "relative", exportPolicy: "all", outlineStyle: "braces" },
};

export const languageMeta = (id: string): LanguageMeta | undefined => LANGUAGE_META[id as LangId];
export const languageMetas = (): readonly LanguageMeta[] => Object.values(LANGUAGE_META);
