import type { Node } from "@vscode/tree-sitter-wasm";
import csharpWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-c-sharp.wasm" with { type: "file" };
import cssWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-css.wasm" with { type: "file" };
import javascriptWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-javascript.wasm" with { type: "file" };
import goWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-go.wasm" with { type: "file" };
import javaWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-java.wasm" with { type: "file" };
import phpWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-php.wasm" with { type: "file" };
import pythonWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-python.wasm" with { type: "file" };
import rubyWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-ruby.wasm" with { type: "file" };
import rustWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-rust.wasm" with { type: "file" };
import tsxWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-tsx.wasm" with { type: "file" };
import typescriptWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm" with { type: "file" };
import { ecmaFinish, ecmaHandlers, ecmaModuleDoc } from "./extract/ecma.ts";
import { csharpFinish, csharpHandlers, csharpModuleDoc } from "./extract/csharp.ts";
import { cssFinish, cssHandlers, cssModuleDoc } from "./extract/css.ts";
import { goFinish, goHandlers, goModuleDoc } from "./extract/go.ts";
import { javaFinish, javaHandlers, javaModuleDoc } from "./extract/java.ts";
import { phpFinish, phpHandlers, phpModuleDoc } from "./extract/php.ts";
import type { Builder } from "./extract/builder.ts";
import type { Handlers } from "./extract/handlers.ts";
import { pythonFinish, pythonHandlers, pythonModuleDoc } from "./extract/python.ts";
import { rubyFinish, rubyHandlers, rubyModuleDoc } from "./extract/ruby.ts";
import { rustFinish, rustHandlers, rustModuleDoc } from "./extract/rust.ts";
import { extractJson, extractYaml } from "./extract/data.ts";
import { extractHtml } from "./extract/html.ts";
import { extractLua } from "./extract/lua.ts";
import { extractMarkdown } from "./extract/markdown.ts";
import { extractRacket } from "./extract/racket.ts";
import type { TextContext, TextExtractResult } from "./extract/text.ts";
import { GO_QUERY } from "./queries/go.ts";
import { JAVASCRIPT_QUERY } from "./queries/javascript.ts";
import { CSHARP_QUERY } from "./queries/csharp.ts";
import { CSS_QUERY } from "./queries/css.ts";
import { JAVA_QUERY } from "./queries/java.ts";
import { PHP_QUERY } from "./queries/php.ts";
import { PYTHON_QUERY } from "./queries/python.ts";
import { RUBY_QUERY } from "./queries/ruby.ts";
import { RUST_QUERY } from "./queries/rust.ts";
import { TSX_QUERY, TYPESCRIPT_QUERY } from "./queries/typescript.ts";
import type { LangId } from "./types.ts";

export type ResolverFamily = "ecma" | "python" | "go" | "rust" | "dotnet" | "java" | "php" | "ruby" | "lua" | "relative";
export type ExportPolicy = "explicit" | "public" | "all";
export type OutlineStyle = "braces" | "indent" | "sections" | "data";

interface BaseLanguageDefinition {
  id: LangId;
  label: string;
  shortLabel: string;
  extensions: readonly string[];
  resolver: ResolverFamily;
  exportPolicy: ExportPolicy;
  outlineStyle: OutlineStyle;
}

export interface TreeLanguageDefinition extends BaseLanguageDefinition {
  parser: "tree-sitter";
  wasm: string;
  query: string;
  handlers: Handlers;
  moduleDoc(source: string, root: Node): string;
  finish(builder: Builder, root: Node): void;
}

export interface TextLanguageDefinition extends BaseLanguageDefinition {
  parser: "text";
  moduleDoc(source: string): string;
  extractText(builder: Builder, context: TextContext): TextExtractResult;
}

export type LanguageDefinition = TreeLanguageDefinition | TextLanguageDefinition;

const DEFINITIONS: Record<LangId, LanguageDefinition> = {
  typescript: {
    parser: "tree-sitter",
    id: "typescript", label: "TypeScript", shortLabel: "TS", extensions: [".ts", ".mts", ".cts"],
    wasm: typescriptWasm, query: TYPESCRIPT_QUERY, handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish,
    resolver: "ecma", exportPolicy: "explicit", outlineStyle: "braces",
  },
  tsx: {
    parser: "tree-sitter",
    id: "tsx", label: "TSX", shortLabel: "TSX", extensions: [".tsx"],
    wasm: tsxWasm, query: TSX_QUERY, handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish,
    resolver: "ecma", exportPolicy: "explicit", outlineStyle: "braces",
  },
  javascript: {
    parser: "tree-sitter",
    id: "javascript", label: "JavaScript", shortLabel: "JS", extensions: [".js", ".mjs", ".cjs", ".jsx"],
    wasm: javascriptWasm, query: JAVASCRIPT_QUERY, handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish,
    resolver: "ecma", exportPolicy: "explicit", outlineStyle: "braces",
  },
  python: {
    parser: "tree-sitter",
    id: "python", label: "Python", shortLabel: "Py", extensions: [".py", ".pyi"],
    wasm: pythonWasm, query: PYTHON_QUERY, handlers: pythonHandlers, moduleDoc: pythonModuleDoc, finish: pythonFinish,
    resolver: "python", exportPolicy: "all", outlineStyle: "indent",
  },
  go: {
    parser: "tree-sitter",
    id: "go", label: "Go", shortLabel: "Go", extensions: [".go"],
    wasm: goWasm, query: GO_QUERY, handlers: goHandlers, moduleDoc: goModuleDoc, finish: goFinish,
    resolver: "go", exportPolicy: "public", outlineStyle: "braces",
  },
  rust: {
    parser: "tree-sitter",
    id: "rust", label: "Rust", shortLabel: "Rust", extensions: [".rs"],
    wasm: rustWasm, query: RUST_QUERY, handlers: rustHandlers, moduleDoc: rustModuleDoc, finish: rustFinish,
    resolver: "rust", exportPolicy: "public", outlineStyle: "braces",
  },
  csharp: {
    parser: "tree-sitter",
    id: "csharp", label: "C#", shortLabel: "C#", extensions: [".cs"],
    wasm: csharpWasm, query: CSHARP_QUERY, handlers: csharpHandlers, moduleDoc: csharpModuleDoc, finish: csharpFinish,
    resolver: "dotnet", exportPolicy: "explicit", outlineStyle: "braces",
  },
  java: {
    parser: "tree-sitter",
    id: "java", label: "Java", shortLabel: "Java", extensions: [".java"],
    wasm: javaWasm, query: JAVA_QUERY, handlers: javaHandlers, moduleDoc: javaModuleDoc, finish: javaFinish,
    resolver: "java", exportPolicy: "explicit", outlineStyle: "braces",
  },
  php: {
    parser: "tree-sitter",
    id: "php", label: "PHP", shortLabel: "PHP", extensions: [".php", ".phtml"],
    wasm: phpWasm, query: PHP_QUERY, handlers: phpHandlers, moduleDoc: phpModuleDoc, finish: phpFinish,
    resolver: "php", exportPolicy: "all", outlineStyle: "braces",
  },
  ruby: {
    parser: "tree-sitter",
    id: "ruby", label: "Ruby", shortLabel: "Rb", extensions: [".rb", ".rake"],
    wasm: rubyWasm, query: RUBY_QUERY, handlers: rubyHandlers, moduleDoc: rubyModuleDoc, finish: rubyFinish,
    resolver: "ruby", exportPolicy: "all", outlineStyle: "indent",
  },
  lua: {
    parser: "text", id: "lua", label: "Lua", shortLabel: "Lua", extensions: [".lua"],
    moduleDoc: () => "", extractText: extractLua, resolver: "lua", exportPolicy: "all", outlineStyle: "indent",
  },
  racket: {
    parser: "text", id: "racket", label: "Racket", shortLabel: "Rkt", extensions: [".rkt", ".rktl", ".scrbl"],
    moduleDoc: () => "", extractText: extractRacket, resolver: "relative", exportPolicy: "explicit", outlineStyle: "sections",
  },
  json: {
    parser: "text", id: "json", label: "JSON", shortLabel: "JSON", extensions: [".json", ".jsonc"],
    moduleDoc: () => "", extractText: extractJson, resolver: "relative", exportPolicy: "all", outlineStyle: "data",
  },
  yaml: {
    parser: "text", id: "yaml", label: "YAML", shortLabel: "YAML", extensions: [".yaml", ".yml"],
    moduleDoc: () => "", extractText: extractYaml, resolver: "relative", exportPolicy: "all", outlineStyle: "data",
  },
  markdown: {
    parser: "text", id: "markdown", label: "Markdown", shortLabel: "MD", extensions: [".md", ".markdown"],
    moduleDoc: () => "", extractText: extractMarkdown, resolver: "relative", exportPolicy: "all", outlineStyle: "sections",
  },
  html: {
    parser: "text", id: "html", label: "HTML/HTMX", shortLabel: "HTML", extensions: [".html", ".htm"],
    moduleDoc: () => "", extractText: extractHtml, resolver: "relative", exportPolicy: "all", outlineStyle: "sections",
  },
  css: {
    parser: "tree-sitter", id: "css", label: "CSS", shortLabel: "CSS", extensions: [".css"],
    wasm: cssWasm, query: CSS_QUERY, handlers: cssHandlers, moduleDoc: cssModuleDoc, finish: cssFinish,
    resolver: "relative", exportPolicy: "all", outlineStyle: "braces",
  },
};

export function languageDefinition(id: LangId): LanguageDefinition {
  return DEFINITIONS[id];
}

export function registeredLanguage(id: string): LanguageDefinition | undefined {
  return DEFINITIONS[id as LangId];
}

export function languageDefinitions(): readonly LanguageDefinition[] {
  return Object.values(DEFINITIONS);
}
