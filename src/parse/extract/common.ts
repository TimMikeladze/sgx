import type { Node } from "@vscode/tree-sitter-wasm";
import { Builder, commentsAbove } from "./builder.ts";

export const docAbove = (b: Builder, n: Node): string => commentsAbove(b, n, (s) => /^\s*(?:\/\/\/|\/\*\*|#)/.test(s));

export function publicByText(b: Builder, n: Node, defaultValue = false): boolean {
  const head = declarationHead(b, n);
  if (/\b(?:private|protected|internal)\b/.test(head)) return false;
  return /\bpublic\b/.test(head) || defaultValue;
}

export function declarationHead(b: Builder, n: Node): string {
  const body = n.childForFieldName("body") ?? n.namedChildren.find((c) => c !== null && /(?:_body|declaration_list|block)$/.test(c.type));
  const raw = b.text(n);
  const structural = [raw.indexOf("{"), raw.indexOf("=>")].filter((x) => x >= 0);
  const end = body ? body.startIndex - n.startIndex : structural.length ? Math.min(...structural) : raw.length;
  return raw.slice(0, end).replace(/\s+/g, " ").trim().replace(/[;{]\s*$/, "");
}

export function memberParts(raw: string, separators = /(?:\.|::)/): { name: string; member: string | null } {
  const parts = raw.trim().split(separators).filter(Boolean);
  const name = parts.pop() ?? raw.trim();
  return { name, member: parts.length ? parts.join(".") : null };
}
