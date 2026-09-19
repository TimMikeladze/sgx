import type { LangId } from "./types.ts";
import { languageDefinitions } from "./registry.ts";

const BY_EXT = new Map<string, LangId>(languageDefinitions().flatMap((d) => d.extensions.map((ext) => [ext, d.id] as const)));

/** Language by file extension (case-insensitive); null when cairn has no parser for it. */
export function detectLanguage(path: string): LangId | null {
  const base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null;
  return BY_EXT.get(base.slice(dot).toLowerCase()) ?? null;
}
