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
import { extractGraphql } from "./extract/graphql.ts";
import { extractLua } from "./extract/lua.ts";
import { extractMarkdown, markdownModuleDoc } from "./extract/markdown.ts";
import { extractRacket } from "./extract/racket.ts";
import { extractSql, sqlModuleDoc } from "./extract/sql.ts";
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
import { LANGUAGE_META, type LanguageMeta } from "./language-meta.ts";
import type { LangId } from "./types.ts";

interface BaseLanguageDefinition extends LanguageMeta {}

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
    ...LANGUAGE_META.typescript,
    wasm: typescriptWasm, query: TYPESCRIPT_QUERY, handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish,
  },
  tsx: {
    parser: "tree-sitter",
    ...LANGUAGE_META.tsx,
    wasm: tsxWasm, query: TSX_QUERY, handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish,
  },
  javascript: {
    parser: "tree-sitter",
    ...LANGUAGE_META.javascript,
    wasm: javascriptWasm, query: JAVASCRIPT_QUERY, handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish,
  },
  python: {
    parser: "tree-sitter",
    ...LANGUAGE_META.python,
    wasm: pythonWasm, query: PYTHON_QUERY, handlers: pythonHandlers, moduleDoc: pythonModuleDoc, finish: pythonFinish,
  },
  go: {
    parser: "tree-sitter",
    ...LANGUAGE_META.go,
    wasm: goWasm, query: GO_QUERY, handlers: goHandlers, moduleDoc: goModuleDoc, finish: goFinish,
  },
  rust: {
    parser: "tree-sitter",
    ...LANGUAGE_META.rust,
    wasm: rustWasm, query: RUST_QUERY, handlers: rustHandlers, moduleDoc: rustModuleDoc, finish: rustFinish,
  },
  csharp: {
    parser: "tree-sitter",
    ...LANGUAGE_META.csharp,
    wasm: csharpWasm, query: CSHARP_QUERY, handlers: csharpHandlers, moduleDoc: csharpModuleDoc, finish: csharpFinish,
  },
  java: {
    parser: "tree-sitter",
    ...LANGUAGE_META.java,
    wasm: javaWasm, query: JAVA_QUERY, handlers: javaHandlers, moduleDoc: javaModuleDoc, finish: javaFinish,
  },
  php: {
    parser: "tree-sitter",
    ...LANGUAGE_META.php,
    wasm: phpWasm, query: PHP_QUERY, handlers: phpHandlers, moduleDoc: phpModuleDoc, finish: phpFinish,
  },
  ruby: {
    parser: "tree-sitter",
    ...LANGUAGE_META.ruby,
    wasm: rubyWasm, query: RUBY_QUERY, handlers: rubyHandlers, moduleDoc: rubyModuleDoc, finish: rubyFinish,
  },
  lua: {
    parser: "text", ...LANGUAGE_META.lua,
    moduleDoc: () => "", extractText: extractLua,
  },
  racket: {
    parser: "text", ...LANGUAGE_META.racket,
    moduleDoc: () => "", extractText: extractRacket,
  },
  sql: {
    parser: "text", ...LANGUAGE_META.sql,
    moduleDoc: sqlModuleDoc, extractText: extractSql,
  },
  json: {
    parser: "text", ...LANGUAGE_META.json,
    moduleDoc: () => "", extractText: extractJson,
  },
  yaml: {
    parser: "text", ...LANGUAGE_META.yaml,
    moduleDoc: () => "", extractText: extractYaml,
  },
  markdown: {
    parser: "text", ...LANGUAGE_META.markdown,
    moduleDoc: markdownModuleDoc, extractText: extractMarkdown,
  },
  html: {
    parser: "text", ...LANGUAGE_META.html,
    moduleDoc: () => "", extractText: extractHtml,
  },
  css: {
    parser: "tree-sitter", ...LANGUAGE_META.css,
    wasm: cssWasm, query: CSS_QUERY, handlers: cssHandlers, moduleDoc: cssModuleDoc, finish: cssFinish,
  },
  graphql: {
    parser: "text", ...LANGUAGE_META.graphql,
    moduleDoc: () => "", extractText: extractGraphql,
  },
};

export function languageDefinition(id: LangId): LanguageDefinition {
  return DEFINITIONS[id];
}
