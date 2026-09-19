import type { Node } from "@vscode/tree-sitter-wasm";
import { Builder, commentsAbove } from "./builder.ts";

export const docAbove = (b: Builder, n: Node): string => commentsAbove(b, n, (s) => /^\s*(?:\/\/\/|\/\*\*|#)/.test(s));

export function publicByText(b: Builder, n: Node, defaultValue = false): boolean {
  const head = b.text(n).slice(0, 160);
  if (/\b(?:private|protected|internal)\b/.test(head)) return false;
  return /\bpublic\b/.test(head) || defaultValue;
}

export function declarationHead(b: Builder, n: Node): string {
  const body = n.childForFieldName("body");
  return b.text(n).slice(0, (body?.startIndex ?? n.endIndex) - n.startIndex).replace(/\s+/g, " ").trim().replace(/[;{]\s*$/, "");
}

export function memberParts(raw: string, separators = /(?:\.|::)/): { name: string; member: string | null } {
  const parts = raw.trim().split(separators).filter(Boolean);
  const name = parts.pop() ?? raw.trim();
  return { name, member: parts.length ? parts.join(".") : null };
}
