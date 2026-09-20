/** Version 1 code lookup wire records. Scores rank evidence; they are not probabilities. */
export interface Snapshot { root: string; generation: string; epoch: number; sgx_version: string }
export interface CodeSymbol {
  handle: string; path: string; qualname: string; kind: string;
  start_line: number; end_line: number; body_hash: string;
  signature: string; doc: string; code: string; level: 0 | 1 | 2 | 3; score: number | null;
}
export interface Coverage { path: string; parser: "tree-sitter" | "structural" | "none"; status: "ok" | "partial" | "skipped" | "unknown" }
export interface LookupReply {
  version: 1; status: "ok" | "ambiguous" | "not-found" | "stale"; snapshot: Snapshot;
  candidates: CodeSymbol[]; primary: CodeSymbol | null; related: CodeSymbol[];
  context: string; tokens: number; truncated: boolean; coverage: Coverage[];
  diagnostic: { code: string; message: string } | null;
}
export interface CandidatesRequest { query: string; kind: "symbol" | "concept"; limit: number; budget: number; expand: boolean }
export interface MaterializeRequest { expected: Snapshot; handle: string; budget: number }
export function emptyReply(snapshot: Snapshot, status: LookupReply["status"] = "ok", code?: string): LookupReply {
  return { version: 1, status, snapshot, candidates: [], primary: null, related: [], context: "", tokens: 0, truncated: false, coverage: [], diagnostic: code ? { code, message: code } : null };
}
