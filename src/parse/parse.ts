import type { Node, Tree } from "@vscode/tree-sitter-wasm";
import { Builder, ByteMap, hashOf } from "./extract/builder.ts";
import { ecmaFinish, ecmaHandlers, ecmaModuleDoc } from "./extract/ecma.ts";
import { goFinish, goHandlers, goModuleDoc } from "./extract/go.ts";
import type { Handlers } from "./extract/handlers.ts";
import { pythonFinish, pythonHandlers, pythonModuleDoc } from "./extract/python.ts";
import { detectLanguage } from "./lang.ts";
import { loadLanguage } from "./runtime.ts";
import { MAX_PARSE_BYTES, type LangId, type ParseRequest, type ParseResult, type SkipReason } from "./types.ts";

interface Extractor {
  handlers: Handlers;
  moduleDoc(source: string, root: Node): string;
  finish(b: Builder, root: Node): void;
}

const EXTRACTORS: Record<LangId, Extractor> = {
  typescript: { handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish },
  tsx: { handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish },
  javascript: { handlers: ecmaHandlers, moduleDoc: ecmaModuleDoc, finish: ecmaFinish },
  python: { handlers: pythonHandlers, moduleDoc: pythonModuleDoc, finish: pythonFinish },
  go: { handlers: goHandlers, moduleDoc: goModuleDoc, finish: goFinish },
};

function empty(path: string, lang: LangId | null, skipped: SkipReason, extra: Partial<ParseResult> = {}): ParseResult {
  return { path, lang, status: "skipped", skipped, size: 0, loc: 0, hash: "", symbols: [], refs: [], imports: [], exports: [], tests: [], entry: false, ...extra };
}

function countLines(s: string): number {
  if (s.length === 0) return 0;
  let n = 1;
  for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) n++;
  return s.endsWith("\n") ? n - 1 : n;
}

/** NUL bytes in the first 8 KB mark binary content, as git does. */
function looksBinary(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, 8000);
  for (let i = 0; i < end; i++) if (bytes[i] === 0) return true;
  return false;
}

/**
 * Parse one file into plain records. Never throws: unreadable, binary, oversized and
 * unsupported input comes back as a `skipped` result, syntax errors as `partial`.
 */
export async function parseFile(req: ParseRequest): Promise<ParseResult> {
  const { path } = req;
  const lang = detectLanguage(path);
  if (!lang) return empty(path, null, "unsupported-language");
  try {
    let source: string;
    let size: number;
    let bom = 0;
    let hash: string;
    if (req.source !== undefined) {
      size = Buffer.byteLength(req.source);
      if (size > MAX_PARSE_BYTES) return empty(path, lang, "too-large", { size });
      if (req.source.includes("\0")) return empty(path, lang, "binary", { size });
      hash = hashOf(req.source);
      source = req.source;
      if (source.charCodeAt(0) === 0xfeff) {
        source = source.slice(1);
        bom = 3;
      }
    } else {
      if (!req.absPath) return empty(path, lang, "unreadable", { error: "no source or absPath" });
      const file = Bun.file(req.absPath);
      size = file.size;
      if (size > MAX_PARSE_BYTES) return empty(path, lang, "too-large", { size });
      let bytes: Uint8Array;
      try {
        bytes = await file.bytes();
      } catch (e) {
        return empty(path, lang, "unreadable", { error: (e as Error).message });
      }
      size = bytes.length;
      if (looksBinary(bytes)) return empty(path, lang, "binary", { size });
      hash = Bun.hash(bytes).toString(36);
      source = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
      if (source.charCodeAt(0) === 0xfeff) {
        source = source.slice(1);
        bom = 3;
      }
    }
    return await extract(path, lang, source, size, bom, hash);
  } catch (e) {
    return empty(path, lang, "error", { error: e instanceof Error ? e.message : String(e) });
  }
}

async function extract(path: string, lang: LangId, source: string, size: number, bom: number, hash: string): Promise<ParseResult> {
  const { parser, query } = await loadLanguage(lang);
  const tree: Tree | null = parser.parse(source);
  if (!tree) return empty(path, lang, "timeout", { size, hash });
  try {
    const root = tree.rootNode;
    const ex = EXTRACTORS[lang];
    const loc = countLines(source);
    const b = new Builder(source, path, new ByteMap(source, bom), loc, size, ex.moduleDoc(source, root));
    b.symbols[0]!.bodyHash = hash;
    const caps = query.captures(root);
    caps.sort((x, y) => x.node.startIndex - y.node.startIndex || y.node.endIndex - x.node.endIndex);
    for (const c of caps) {
      const h = ex.handlers[c.name];
      if (h) h(b, c.node);
    }
    ex.finish(b, root);
    const symbols = b.finish();
    return {
      path,
      lang,
      status: root.hasError ? "partial" : "ok",
      size,
      loc,
      hash,
      symbols,
      refs: b.refs,
      imports: b.imports,
      exports: b.exports,
      tests: b.tests,
      entry: b.entry,
    };
  } finally {
    tree.delete();
  }
}
