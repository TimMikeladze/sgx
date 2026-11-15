/**
 * A small lexer for the code view (docs/v2/ui.md, "Reading code"): comments, strings, numbers,
 * keywords and identifiers for the languages the index parses. It is not a parser. A quote inside a
 * JavaScript regex literal is the case that goes wrong in lexers this size, so regex literals are
 * recognised; anything else unusual costs at most the colour of one line.
 */
export type TokenType = "kw" | "str" | "num" | "com" | "id" | "txt";

export interface Token {
  t: TokenType;
  s: string;
}

interface Lang {
  line: string[];
  block?: [string, string];
  /** Quotes that open a string ending on the same line. */
  quotes: string;
  /** Quotes that open a string running over lines. */
  multi?: string[];
  /** `'x'` is a character, and a lone `'` (a Rust lifetime) is not a string. */
  charLiteral?: boolean;
  regex?: boolean;
  kw: Set<string>;
}

const words = (s: string): Set<string> => new Set(s.split(" "));

const JS = words(
  "abstract as async await break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let namespace new null of private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while yield",
);
const C_LIKE = words(
  "abstract as async await base bool boolean break byte case catch char class const continue default delegate do double else enum explicit extends extern false final finally float for foreach goto if implements import in instanceof int interface internal is long namespace native new null nullptr operator out override package private protected public readonly ref return short sizeof static struct super switch synchronized template this throw throws true try typedef typename union unsigned using var virtual void volatile while",
);
const GO = words("break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range return select struct switch true type var");
const RUST = words(
  "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
);
const PYTHON = words("and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield");
const RUBY = words("alias and begin break case class def defined? do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield");
const LUA = words("and break do else elseif end false for function goto if in local nil not or repeat return then true until while");
const PHP = words(
  "abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile extends false final finally fn for foreach function global if implements include instanceof insteadof interface isset list match namespace new null or print private protected public readonly require return static switch throw trait true try unset use var while yield",
);
const NONE = new Set<string>();

const C_STYLE: Omit<Lang, "kw"> = { line: ["//"], block: ["/*", "*/"], quotes: '"', charLiteral: true };

const LANGS: Record<string, Lang> = {
  typescript: { line: ["//"], block: ["/*", "*/"], quotes: "\"'", multi: ["`"], regex: true, kw: JS },
  go: { ...C_STYLE, multi: ["`"], kw: GO },
  rust: { ...C_STYLE, kw: RUST },
  java: { ...C_STYLE, kw: C_LIKE },
  php: { line: ["//", "#"], block: ["/*", "*/"], quotes: "\"'", kw: PHP },
  python: { line: ["#"], quotes: "\"'", multi: ['"""', "'''"], kw: PYTHON },
  ruby: { line: ["#"], quotes: "\"'", kw: RUBY },
  lua: { line: ["--"], quotes: "\"'", kw: LUA },
  racket: { line: [";"], quotes: '"', kw: NONE },
  shell: { line: ["#"], quotes: "\"'", kw: words("case do done elif else esac export fi for function if in local return then while") },
  config: { line: ["#"], quotes: "\"'", kw: words("true false null") },
  json: { line: [], quotes: '"', kw: words("true false null") },
  css: { line: [], block: ["/*", "*/"], quotes: "\"'", kw: NONE },
};
const ALIAS: Record<string, string> = { tsx: "typescript", javascript: "typescript", jsx: "typescript", csharp: "java", c: "java", cpp: "java", kotlin: "java", swift: "java", bash: "shell", sh: "shell", zsh: "shell", yaml: "config", toml: "config", scss: "css" };

const IDENT_START = /[A-Za-z_$]/;
const IDENT = /[\w$]/;
/** After these a `/` starts a regex literal, not a division. */
const BEFORE_REGEX = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", "return", "typeof", "case", "in", "of", "void", "delete", "throw", "new", "else", "do"]);

/** Tokens per line. A language the lexer doesn't know comes back as plain lines. */
export function tokenize(text: string, lang: string): Token[][] {
  const L = LANGS[ALIAS[lang] ?? lang];
  if (!L) return text.split("\n").map((s) => [{ t: "txt", s }]);
  const lines: Token[][] = [[]];
  const push = (t: TokenType, s: string): void => {
    if (!s) return;
    const parts = s.split("\n");
    for (let k = 0; k < parts.length; k++) {
      if (k > 0) lines.push([]);
      const row = lines[lines.length - 1]!;
      const part = parts[k]!;
      if (!part) continue;
      const last = row[row.length - 1];
      if (last && last.t === t && t === "txt") last.s += part;
      else row.push({ t, s: part });
    }
  };
  const n = text.length;
  /** The last token that wasn't whitespace or a comment: decides whether `/` opens a regex. */
  let prev = "";
  let i = 0;
  const lineEnd = (from: number): number => {
    const e = text.indexOf("\n", from);
    return e < 0 ? n : e;
  };
  while (i < n) {
    const c = text[i]!;
    if (c === "\n" || c === " " || c === "\t" || c === "\r") {
      let j = i + 1;
      while (j < n && (text[j] === " " || text[j] === "\t" || text[j] === "\n" || text[j] === "\r")) j++;
      push("txt", text.slice(i, j));
      i = j;
      continue;
    }
    if (L.line.some((m) => text.startsWith(m, i))) {
      const e = lineEnd(i);
      push("com", text.slice(i, e));
      i = e;
      continue;
    }
    if (L.block && text.startsWith(L.block[0], i)) {
      const e = text.indexOf(L.block[1], i + L.block[0].length);
      const end = e < 0 ? n : e + L.block[1].length;
      push("com", text.slice(i, end));
      i = end;
      continue;
    }
    const multi = L.multi?.find((m) => text.startsWith(m, i));
    if (multi) {
      let j = i + multi.length;
      while (j < n && !text.startsWith(multi, j)) j += text[j] === "\\" ? 2 : 1;
      const end = Math.min(n, j + multi.length);
      push("str", text.slice(i, end));
      i = end;
      prev = "str";
      continue;
    }
    if (c === "'" && L.charLiteral) {
      const m = /^'(\\.[^']{0,8}|[^\\'\n])'/.exec(text.slice(i, i + 14));
      push(m ? "str" : "txt", m ? m[0] : c);
      i += m ? m[0].length : 1;
      prev = m ? "str" : c;
      continue;
    }
    if (L.quotes.includes(c)) {
      const stop = lineEnd(i);
      let j = i + 1;
      while (j < stop && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      const end = Math.min(stop, j + 1);
      push("str", text.slice(i, end));
      i = end;
      prev = "str";
      continue;
    }
    if (c === "/" && L.regex && BEFORE_REGEX.has(prev)) {
      const stop = lineEnd(i);
      let j = i + 1;
      let inClass = false;
      while (j < stop) {
        const ch = text[j]!;
        if (ch === "\\") j++;
        else if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) break;
        j++;
      }
      if (j < stop && j > i + 1) {
        let end = j + 1;
        while (end < stop && /[a-z]/.test(text[end]!)) end++;
        push("str", text.slice(i, end));
        i = end;
        prev = "str";
        continue;
      }
    }
    if (IDENT_START.test(c)) {
      let j = i + 1;
      while (j < n && IDENT.test(text[j]!)) j++;
      const word = text.slice(i, j);
      push(L.kw.has(word) ? "kw" : "id", word);
      prev = word;
      i = j;
      continue;
    }
    if (c >= "0" && c <= "9") {
      let j = i + 1;
      while (j < n && /[\w.]/.test(text[j]!)) j++;
      push("num", text.slice(i, j));
      prev = "num";
      i = j;
      continue;
    }
    push("txt", c);
    prev = c;
    i++;
  }
  return lines;
}
