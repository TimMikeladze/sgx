import { Builder, collapse } from "./builder.ts";
import type { DocMeta } from "../types.ts";
import { TextContext } from "./text.ts";

/**
 * YAML front matter: the `---` fenced block at the very top of a document. This is where a
 * document says what it is and, through `covers`, what it governs — see `docs/documents.md`.
 * Parsed with the same line scanner the YAML extractor uses, not a YAML library: front matter is
 * shallow by convention, and a parser that never throws is worth more here than one that is exact.
 */

export interface FrontMatter {
  /** Rows of the block, in order. `value` is "" for a block key. */
  rows: { row: number; indent: number; name: string; value: string }[];
  /** 0-based row of the opening `---`, and of the line after the closing one. */
  startRow: number;
  endRow: number;
}

const FENCE = /^(?:---|\+\+\+)\s*$/;

export function frontMatter(lines: readonly string[]): FrontMatter | null {
  if (lines.length < 2 || !FENCE.test(lines[0] ?? "")) return null;
  let close = -1;
  for (let row = 1; row < lines.length; row++) {
    if (FENCE.test(lines[row] ?? "")) {
      close = row;
      break;
    }
  }
  if (close < 0) return null;
  const rows: FrontMatter["rows"] = [];
  for (let row = 1; row < close; row++) {
    const m = /^(\s*)([^\s#][^:]*):(?:\s*(.*))?$/.exec(lines[row] ?? "");
    if (m) rows.push({ row, indent: m[1]!.length, name: m[2]!.trim(), value: (m[3] ?? "").trim() });
  }
  return { rows, startRow: 0, endRow: close + 1 };
}

const strip = (value: string): string => value.replace(/^['"]|['"]$/g, "").trim();

/** `covers: a, b`, `covers: [a, b]` or a `- ` list under `covers:`. */
function listValue(fm: FrontMatter, lines: readonly string[], index: number): string[] {
  const row = fm.rows[index]!;
  if (row.value !== "") {
    const inline = row.value.replace(/^\[|\]$/g, "");
    return inline.split(",").map(strip).filter(Boolean);
  }
  const out: string[] = [];
  for (let r = row.row + 1; r < fm.endRow - 1; r++) {
    const line = lines[r] ?? "";
    const item = /^(\s*)-\s+(.*)$/.exec(line);
    if (!item || item[1]!.length <= row.indent) break;
    out.push(strip(item[2]!));
  }
  return out.filter(Boolean);
}

/**
 * Emit every front-matter key as a symbol and read the five keys that mean something to sgx.
 * Scalars are included: `status: draft` is the kind of thing people search for.
 */
export function extractFrontMatter(b: Builder, t: TextContext, fm: FrontMatter): DocMeta {
  const meta: DocMeta = { title: "", description: "", owner: "", status: "", covers: [] };
  for (let i = 0; i < fm.rows.length; i++) {
    const r = fm.rows[i]!;
    let end = fm.endRow - 1;
    for (let j = i + 1; j < fm.rows.length; j++) {
      if (fm.rows[j]!.indent <= r.indent) {
        end = fm.rows[j]!.row;
        break;
      }
    }
    const span = t.blockSpan(r.row, r.value === "" ? end : r.row + 1);
    b.addSymbol({
      node: span,
      anchor: span,
      name: r.name,
      kind: "key",
      signature: collapse(r.value === "" ? `${r.name}:` : `${r.name}: ${r.value}`, 120),
      exported: true,
    });
    if (r.indent !== 0) continue;
    const key = r.name.toLowerCase();
    if (key === "title") meta.title = strip(r.value);
    else if (key === "description" || key === "summary") meta.description = strip(r.value);
    else if (key === "owner" || key === "owners") meta.owner = listValue(fm, t.lines, i).join(", ");
    else if (key === "status") meta.status = strip(r.value).toLowerCase();
    else if (key === "covers" || key === "documents") meta.covers = listValue(fm, t.lines, i);
  }
  return meta;
}
