import type { LangId } from "./types.ts";

const BY_EXT: Record<string, LangId> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
};

/** Language by file extension (case-insensitive); null when cairn has no parser for it. */
export function detectLanguage(path: string): LangId | null {
  const base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null;
  return BY_EXT[base.slice(dot).toLowerCase()] ?? null;
}
