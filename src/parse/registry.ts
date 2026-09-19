import type { Node } from "@vscode/tree-sitter-wasm";
import javascriptWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-javascript.wasm" with { type: "file" };
import goWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-go.wasm" with { type: "file" };
import pythonWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-python.wasm" with { type: "file" };
import rustWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-rust.wasm" with { type: "file" };
import tsxWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-tsx.wasm" with { type: "file" };
import typescriptWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm" with { type: "file" };
import { ecmaFinish, ecmaHandlers, ecmaModuleDoc } from "./extract/ecma.ts";
import { goFinish, goHandlers, goModuleDoc } from "./extract/go.ts";
import type { Builder } from "./extract/builder.ts";
import type { Handlers } from "./extract/handlers.ts";
import { pythonFinish, pythonHandlers, pythonModuleDoc } from "./extract/python.ts";
import { rustFinish, rustHandlers, rustModuleDoc } from "./extract/rust.ts";
import { GO_QUERY } from "./queries/go.ts";
import { JAVASCRIPT_QUERY } from "./queries/javascript.ts";
import { PYTHON_QUERY } from "./queries/python.ts";
import { RUST_QUERY } from "./queries/rust.ts";
import { TSX_QUERY, TYPESCRIPT_QUERY } from "./queries/typescript.ts";
import type { LangId } from "./types.ts";

export type ResolverFamily = "ecma" | "python" | "go" | "rust";
export type ExportPolicy = "explicit" | "public" | "all";
export type OutlineStyle = "braces" | "indent" | "sections" | "data";

export interface LanguageDefinition {
  id: LangId;
  label: string;
  shortLabel: string;
  extensions: readonly string[];
  wasm: string;
  query: string;
  handlers: Handlers;
  moduleDoc(source: string, root: Node): string;
  finish(builder: Builder, root: Node): void;
  resolver: ResolverFamily;
  exportPolicy: ExportPolicy;
  outlineStyle: OutlineStyle;
}

const DEFINITIONS: Record<LangId, LanguageDefinition> = {
  typescript: {
    id: "typescript", label: "TypeScript", shortLabel: "TS", extensions: [".ts", ".mts", ".cts"],
    wasm: typescriptWasm, query: TYPESCRIPT_QUERY, handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish,
    resolver: "ecma", exportPolicy: "explicit", outlineStyle: "braces",
  },
  tsx: {
    id: "tsx", label: "TSX", shortLabel: "TSX", extensions: [".tsx"],
    wasm: tsxWasm, query: TSX_QUERY, handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish,
    resolver: "ecma", exportPolicy: "explicit", outlineStyle: "braces",
  },
  javascript: {
    id: "javascript", label: "JavaScript", shortLabel: "JS", extensions: [".js", ".mjs", ".cjs", ".jsx"],
    wasm: javascriptWasm, query: JAVASCRIPT_QUERY, handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish,
    resolver: "ecma", exportPolicy: "explicit", outlineStyle: "braces",
  },
  python: {
    id: "python", label: "Python", shortLabel: "Py", extensions: [".py", ".pyi"],
    wasm: pythonWasm, query: PYTHON_QUERY, handlers: pythonHandlers, moduleDoc: pythonModuleDoc, finish: pythonFinish,
    resolver: "python", exportPolicy: "all", outlineStyle: "indent",
  },
  go: {
    id: "go", label: "Go", shortLabel: "Go", extensions: [".go"],
    wasm: goWasm, query: GO_QUERY, handlers: goHandlers, moduleDoc: goModuleDoc, finish: goFinish,
    resolver: "go", exportPolicy: "public", outlineStyle: "braces",
  },
  rust: {
    id: "rust", label: "Rust", shortLabel: "Rust", extensions: [".rs"],
    wasm: rustWasm, query: RUST_QUERY, handlers: rustHandlers, moduleDoc: rustModuleDoc, finish: rustFinish,
    resolver: "rust", exportPolicy: "public", outlineStyle: "braces",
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
