import { Language, Parser, Query } from "@vscode/tree-sitter-wasm";
// Every .wasm is embedded in the compiled binary via `type: "file"` and loaded from bytes,
// never from a path next to the executable. Do not use web-tree-sitter/tree-sitter-wasms (ABI mismatch).
import runtimeWasm from "@vscode/tree-sitter-wasm/wasm/tree-sitter.wasm" with { type: "file" };
import { languageDefinition } from "./registry.ts";
import type { LangId } from "./types.ts";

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
    const g = languageDefinition(lang);
    if (g.parser !== "tree-sitter") throw new Error(`${lang} does not use tree-sitter`);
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
