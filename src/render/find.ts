import type { FindHit } from "../index/search.ts";

const KIND_LABEL: Record<string, string> = {
  function: "fn",
  method: "method",
  class: "class",
  struct: "struct",
  interface: "iface",
  type: "type",
  enum: "enum",
  namespace: "ns",
  const: "const",
  variable: "var",
  module: "module",
  section: "section",
  key: "key",
  selector: "selector",
  property: "property",
  element: "element",
};

export const kindLabel = (kind: string): string => KIND_LABEL[kind] ?? kind;

const SIGNATURE_MAX = 100;

/** The L1 line of a symbol: the signature as written, one line, capped. */
export function l1Signature(kind: string, qualname: string, signature: string, name: string): string {
  const sig = (signature || (kind === "module" ? "" : name)).replace(/\s+/g, " ").trim();
  const shown = sig.length > SIGNATURE_MAX ? `${sig.slice(0, SIGNATURE_MAX - 1)}…` : sig;
  // Methods print with their class: `SessionStore.login(token: string): Session`.
  return kind === "method" && qualname.includes(".") && shown.startsWith(name) ? `${qualname.slice(0, qualname.lastIndexOf("."))}.${shown}` : shown;
}

/**
 * `cairn find` text (docs/spec.md §4): `@handle kind signature  path:line`, columns aligned,
 * deterministic, no timestamps.
 */
export function renderFind(hits: FindHit[]): string {
  if (hits.length === 0) return "no matches";
  const kinds = hits.map((h) => kindLabel(h.kind));
  const sigs = hits.map((h) => l1Signature(h.kind, h.qualname, h.signature, h.name));
  const kw = Math.max(...kinds.map((k) => k.length));
  const sw = Math.max(...sigs.map((s) => s.length));
  return hits.map((h, i) => `${h.handle} ${kinds[i]!.padEnd(kw)} ${sigs[i]!.padEnd(sw)}   ${h.path}:${h.line}`).join("\n");
}
