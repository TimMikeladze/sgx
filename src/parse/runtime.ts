import { Language, Parser, Query } from "@vscode/tree-sitter-wasm";
// Every .wasm is embedded in the compiled binary via `type: "file"` and loaded from bytes,
// never from a path next to the executable. Do not use web-tree-sitter/tree-sitter-wasms (ABI mismatch).
import runtimeWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter.wasm" with { type: "file" };
import typescriptWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm" with { type: "file" };
import tsxWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-tsx.wasm" with { type: "file" };
import javascriptWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-javascript.wasm" with { type: "file" };
import pythonWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-python.wasm" with { type: "file" };
import goWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter-go.wasm" with { type: "file" };
import { GO_QUERY } from "./queries/go.ts";
import { JAVASCRIPT_QUERY } from "./queries/javascript.ts";
import { PYTHON_QUERY } from "./queries/python.ts";
import { TSX_QUERY, TYPESCRIPT_QUERY } from "./queries/typescript.ts";
import type { LangId } from "./types.ts";

const GRAMMARS: Record<LangId, { wasm: string; query: string }> = {
  typescript: { wasm: typescriptWasm, query: TYPESCRIPT_QUERY },
  tsx: { wasm: tsxWasm, query: TSX_QUERY },
  javascript: { wasm: javascriptWasm, query: JAVASCRIPT_QUERY },
  python: { wasm: pythonWasm, query: PYTHON_QUERY },
  go: { wasm: goWasm, query: GO_QUERY },
};

export interface LangRuntime {
  parser: Parser;
  query: Query;
}

let ready: Promise<void> | null = null;
const loaded = new Map<LangId, Promise<LangRuntime>>();

function init(): Promise<void> {
  ready ??= (async () => {
    const wasmBinary = await Bun.file(runtimeWasm).arrayBuffer();
    await Parser.init({ wasmBinary } as never);
  })();
  return ready;
}

/** Parser and compiled query for a language; loaded once per thread. */
export function loadLanguage(lang: LangId): Promise<LangRuntime> {
  let p = loaded.get(lang);
  if (!p) {
    const g = GRAMMARS[lang];
    p = (async () => {
      await init();
      const language = await Language.load(new Uint8Array(await Bun.file(g.wasm).arrayBuffer()));
      const parser = new Parser();
      parser.setLanguage(language);
      parser.setTimeoutMicros(5_000_000);
      return { parser, query: new Query(language, g.query) };
    })();
    loaded.set(lang, p);
  }
  return p;
}
