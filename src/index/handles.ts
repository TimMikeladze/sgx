import type { Graph } from "../db/graph.ts";

/** Crockford base32, lowercase (no i, l, o, u): the handle alphabet. */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const MASK64 = (1n << 64n) - 1n;

/** Handle of a symbol identity, `len` characters long (docs/spec.md §3): `@` + base32 of the hash. */
export function handleFor(path: string, qualname: string, kind: string, overload: number, len = 5): string {
  let h = BigInt(Bun.hash(`${path}\0${qualname}\0${kind}\0${overload}`)) & MASK64;
  let s = "";
  if (len > 12) {
    // Out of hash bits: extend with a second, salted hash.
    h ^= (BigInt(Bun.hash(`${path}\0${qualname}\0${kind}\0${overload}\0x`)) & MASK64) << 1n;
    h &= MASK64;
  }
  for (let i = 0; i < Math.min(len, 12); i++) {
    s += ALPHABET[Number(h & 31n)];
    h >>= 5n;
  }
  if (len > 12) s += ALPHABET[Number(BigInt(Bun.hash(`${path}\0${qualname}\0${len}`)) & 31n)]!.repeat(len - 12);
  return `@${s}`;
}

/** First handle of length 5, 6, 7… not in use: lengthened only on a collision. */
export function freshHandle(
  path: string,
  qualname: string,
  kind: string,
  overload: number,
  taken: (handle: string) => boolean,
): string {
  for (let len = 5; ; len++) {
    const h = handleFor(path, qualname, kind, overload, len);
    if (!taken(h)) return h;
  }
}

export interface SymbolRow {
  id: number;
  handle: string;
  name: string;
  qualname: string;
  kind: string;
  path: string;
  start_line: number;
  end_line: number;
  signature: string;
  doc: string;
  exported: number;
  file_id: number;
  body_hash: string;
}

const SELECT_SYMBOL = `SELECT s.id, s.handle, s.name, s.qualname, s.kind, f.path, s.start_line, s.end_line, s.signature, s.doc,
  s.exported, s.file_id, s.body_hash FROM symbols s JOIN files f ON f.id = s.file_id`;

/** Result of resolving a user-supplied symbol reference. */
export type SymbolLookup = { symbol: SymbolRow } | { candidates: SymbolRow[] } | { none: true };

/**
 * Anywhere a handle is accepted, `path#qualname` and a unique bare name are accepted too
 * (docs/spec.md §3). A bare name matching several symbols returns them as `candidates`.
 */
export function lookupSymbol(graph: Graph, ref: string): SymbolLookup {
  const one = (sql: string, ...params: (string | number)[]) => graph.stmt<SymbolRow, any[]>(sql).all(...params);
  let rows: SymbolRow[];
  if (ref.startsWith("@")) {
    rows = one(`${SELECT_SYMBOL} WHERE s.handle = ?`, ref.toLowerCase());
  } else if (ref.includes("#")) {
    const i = ref.indexOf("#");
    rows = one(`${SELECT_SYMBOL} WHERE f.path = ? AND s.qualname = ? ORDER BY s.start_line`, ref.slice(0, i), ref.slice(i + 1));
  } else {
    rows = one(`${SELECT_SYMBOL} WHERE s.name = ? AND s.kind != 'module' ORDER BY f.path, s.start_line`, ref);
    if (rows.length === 0) rows = one(`${SELECT_SYMBOL} WHERE s.qualname = ? ORDER BY f.path, s.start_line`, ref);
  }
  if (rows.length === 0) return { none: true };
  if (rows.length === 1) return { symbol: rows[0]! };
  return { candidates: rows };
}
