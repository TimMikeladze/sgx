import type { Node } from "@vscode/tree-sitter-wasm";
import type { Builder } from "./builder.ts";

/** One handler per query capture name; called in document order. */
export type Handlers = Record<string, (b: Builder, node: Node) => void>;
