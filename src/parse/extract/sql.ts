import { Builder, collapse } from "./builder.ts";
import { TextContext, type TextExtractResult } from "./text.ts";

/**
 * Structural SQL extraction. `@vscode/tree-sitter-wasm` ships no SQL grammar, so this takes the
 * text-extractor path Lua, Racket and GraphQL already use: find the `CREATE`/`ALTER` statements,
 * name what they declare, and emit the table names they mention as ordinary references so a
 * foreign key resolves through the same rules as a function call.
 *
 * Dialect-agnostic on purpose. It reads the shape every dialect shares and ignores the rest.
 */

/** A statement's text with comments and string literals blanked, so keywords inside them never match. */
function blanked(source: string): string {
  const out = source.split("");
  let i = 0;
  const blank = (from: number, to: number) => {
    for (let n = from; n < to && n < out.length; n++) if (out[n] !== "\n") out[n] = " ";
  };
  while (i < source.length) {
    if (source.startsWith("--", i)) {
      const nl = source.indexOf("\n", i);
      const end = nl < 0 ? source.length : nl;
      blank(i, end);
      i = end;
    } else if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (source[i] === "'" || source[i] === '"' || source[i] === "`") {
      const quote = source[i]!;
      let n = i + 1;
      while (n < source.length && source[n] !== quote) n += source[n] === "\\" ? 2 : 1;
      // A double-quoted or back-quoted identifier keeps its text; only string literals are blanked.
      if (quote === "'") blank(i, Math.min(n + 1, source.length));
      i = Math.min(n + 1, source.length);
    } else if (source.startsWith("$$", i)) {
      const end = source.indexOf("$$", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      blank(i + 2, Math.max(i + 2, stop - 2));
      i = stop;
    } else i++;
  }
  return out.join("");
}

/** Statement boundaries: top-level semicolons in the blanked text. */
function statements(scan: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let start = 0, depth = 0;
  for (let i = 0; i < scan.length; i++) {
    const c = scan[i]!;
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) {
      if (scan.slice(start, i).trim() !== "") out.push({ start, end: i });
      start = i + 1;
    }
  }
  if (scan.slice(start).trim() !== "") out.push({ start, end: scan.length });
  return out;
}

const unquote = (name: string): string => name.replace(/^["`\[]|["`\]]$/g, "");
/** `schema.table` keeps only the last part: that is what a reference names. */
const bare = (name: string): string => unquote(name.split(".").pop() ?? name);

/** Matches the body of the outermost parenthesised group starting at or after `from`. */
function parens(scan: string, from: number): { open: number; close: number } | null {
  const open = scan.indexOf("(", from);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < scan.length; i++) {
    if (scan[i] === "(") depth++;
    else if (scan[i] === ")" && --depth === 0) return { open, close: i };
  }
  return { open, close: scan.length };
}

/** Split a `CREATE TABLE` body on top-level commas. */
function items(scan: string, open: number, close: number): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let start = open + 1, depth = 0;
  for (let i = start; i < close; i++) {
    if (scan[i] === "(") depth++;
    else if (scan[i] === ")") depth--;
    else if (scan[i] === "," && depth === 0) {
      out.push({ start, end: i });
      start = i + 1;
    }
  }
  if (scan.slice(start, close).trim() !== "") out.push({ start, end: close });
  return out;
}

/** A constraint clause, not a column. */
const CONSTRAINT = /^\s*(?:CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|EXCLUDE|INDEX|KEY)\b/i;
const IDENT = String.raw`(?:"[^"]+"|\`[^\`]+\`|\[[^\]]+\]|[A-Za-z_][\w$]*)`;
const QUALIFIED = `${IDENT}(?:\\.${IDENT})*`;

const DECLARATION = new RegExp(
  String.raw`^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:GLOBAL\s+|LOCAL\s+|TEMP(?:ORARY)?\s+|UNLOGGED\s+|MATERIALIZED\s+|UNIQUE\s+|RECURSIVE\s+)*` +
    String.raw`(TABLE|VIEW|INDEX|FUNCTION|PROCEDURE|TRIGGER|TYPE|SCHEMA|SEQUENCE|EXTENSION|DATABASE|ROLE)\s+` +
    String.raw`(?:IF\s+NOT\s+EXISTS\s+)?(${QUALIFIED})`,
  "i",
);

const KIND: Record<string, { kind: "table" | "view" | "function" | "enum" | "key"; label: string }> = {
  TABLE: { kind: "table", label: "table" },
  VIEW: { kind: "view", label: "view" },
  INDEX: { kind: "key", label: "index" },
  FUNCTION: { kind: "function", label: "function" },
  PROCEDURE: { kind: "function", label: "procedure" },
  TRIGGER: { kind: "function", label: "trigger" },
  TYPE: { kind: "enum", label: "type" },
  SCHEMA: { kind: "key", label: "schema" },
  SEQUENCE: { kind: "key", label: "sequence" },
  EXTENSION: { kind: "key", label: "extension" },
  DATABASE: { kind: "key", label: "database" },
  ROLE: { kind: "key", label: "role" },
};

/** Table names a statement mentions: what it alters, references, selects from or joins. */
const MENTIONS = new RegExp(String.raw`\b(?:REFERENCES|ALTER\s+TABLE|FROM|JOIN|INTO|UPDATE|ON)\s+(?:ONLY\s+)?(${QUALIFIED})`, "gi");
/** Never resolve these: they are keywords a mention pattern can swallow. */
const NOT_A_TABLE = new Set(["select", "delete", "conflict", "duplicate", "update", "set", "values", "lateral", "only"]);

export function extractSql(b: Builder, t: TextContext): TextExtractResult {
  const scan = blanked(t.source);
  for (const stmt of statements(scan)) {
    const text = scan.slice(stmt.start, stmt.end);
    const declaration = DECLARATION.exec(text);
    let parent: number | undefined;

    if (declaration) {
      const [, keyword, raw] = declaration as unknown as [string, string, string];
      const meta = KIND[keyword.toUpperCase()]!;
      const name = bare(raw);
      const first = t.source.slice(stmt.start, stmt.end).search(/\S/);
      const span = t.span(stmt.start + Math.max(0, first), stmt.end);
      const headEnd = keyword.toUpperCase() === "TABLE" || keyword.toUpperCase() === "FUNCTION" ? (parens(text, declaration.index)?.open ?? text.length) : text.length;
      parent = b.addSymbol({
        node: span,
        anchor: span,
        name,
        kind: meta.kind,
        signature: collapse(`${meta.label} ${name}${meta.label === "table" ? "" : ` ${t.source.slice(stmt.start + declaration.index, stmt.start + headEnd).replace(/^\s*CREATE\s+/i, "").trim()}`}`, 160),
        exported: true,
      });
      b.exports.push({ exported: name, local: name, line: b.line(span) });

      if (keyword.toUpperCase() === "TABLE") {
        const group = parens(text, declaration.index);
        if (group) {
          for (const item of items(text, group.open, group.close)) {
            const body = text.slice(item.start, item.end);
            if (CONSTRAINT.test(body)) continue;
            const column = new RegExp(String.raw`^\s*(${IDENT})\s+(\S)`).exec(body);
            if (!column) continue;
            const offset = item.start + body.indexOf(column[1]!);
            const colSpan = t.span(stmt.start + offset, stmt.start + item.end);
            b.addSymbol({
              node: colSpan,
              anchor: colSpan,
              name: unquote(column[1]!),
              kind: "column",
              signature: collapse(t.source.slice(stmt.start + offset, stmt.start + item.end), 120),
              exported: true,
              parent,
            });
          }
        }
      }
    }

    for (const m of text.matchAll(MENTIONS)) {
      const name = bare(m[1]!);
      if (NOT_A_TABLE.has(name.toLowerCase())) continue;
      const at = stmt.start + m.index! + m[0].lastIndexOf(m[1]!);
      b.addRef(t.span(at, at + m[1]!.length), name, "reference");
    }
  }
  return {};
}

/** The leading `--` comment block of the file, which is where a migration says what it does. */
export function sqlModuleDoc(source: string): string {
  const lines: string[] = [];
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") {
      if (lines.length > 0) break;
      continue;
    }
    if (!trimmed.startsWith("--")) break;
    lines.push(trimmed.replace(/^--+\s?/, ""));
  }
  return collapse(lines.join(" "));
}
