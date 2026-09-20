import type { SourceSpan } from "./builder.ts";
import type { DocLink, DocMeta } from "../types.ts";

export class TextContext {
  readonly lines: string[];
  readonly offsets: number[] = [];

  constructor(readonly source: string) {
    this.lines = source.split("\n");
    let offset = 0;
    for (const line of this.lines) {
      this.offsets.push(offset);
      offset += line.length + 1;
    }
  }

  span(start: number, end: number): SourceSpan {
    const at = (index: number) => {
      let lo = 0, hi = this.offsets.length;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (this.offsets[mid]! <= index) lo = mid;
        else hi = mid;
      }
      return { row: lo, column: Math.max(0, index - this.offsets[lo]!) };
    };
    return { startIndex: start, endIndex: end, startPosition: at(start), endPosition: at(end) };
  }

  lineSpan(row: number, startColumn = 0, endColumn = this.lines[row]?.length ?? 0): SourceSpan {
    const base = this.offsets[row] ?? this.source.length;
    return this.span(base + startColumn, base + endColumn);
  }

  blockSpan(startRow: number, endRowExclusive: number): SourceSpan {
    const start = this.offsets[startRow] ?? this.source.length;
    const last = Math.max(startRow, endRowExclusive - 1);
    const end = (this.offsets[last] ?? this.source.length) + (this.lines[last]?.length ?? 0);
    return this.span(start, end);
  }
}

export interface TextExtractResult {
  partial?: boolean;
  /** Front matter a document declared about itself. */
  doc?: DocMeta;
  /** Repository paths a document points at. */
  docLinks?: DocLink[];
}

/** Repository-local resource reference, including bare relative paths. */
export function isLocalResource(source: string): boolean {
  const value = source.trim();
  return value !== "" && !value.startsWith("#") && !value.startsWith("//") && !/^[a-z][a-z\d+.-]*:/i.test(value);
}
