/**
 * Words for search (docs/v2/agent-speed.md): what goes into the index for a symbol, and what is taken
 * out of a question or a grep pattern to look it up. FTS5's porter tokenizer stems both sides, so
 * these functions only split and filter.
 */
import { STOP } from "../v2/text.ts";

/** `touchBrief` → `touch Brief`, `MAX_TOUCH` → `MAX TOUCH`, `src/v2/brief.ts` → `src v2 brief ts`. */
export function splitIdentifiers(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-./\\#:$]+/g, " ");
}

/** Words a question or a grep pattern uses that say nothing about the code it is after. */
const SEARCH_STOP = new Set([
  ...STOP,
  ..."name names give find show tell function functions class method value same make sure there their them they has have had not can could should would will its also only just than then any all some one two other each does doing done before after while once still been being here".split(" "),
  // What's left of a contraction once the apostrophe splits it: `shouldn't` searched for `shouldn`.
  ..."don didn doesn isn wasn aren weren hasn haven hadn shouldn couldn wouldn won".split(" "),
]);

/**
 * The words to look up for a question (`where does sgx decide an agent has seen a note`) or a regex an
 * agent passed to grep (`(?i)(max|cap|limit)\\w*note`): identifiers split, regex escapes, inline flags,
 * numbers, short words and stop words dropped, lowercased, first occurrence kept.
 */
export function queryTerms(text: string, max = 12): string[] {
  const cleaned = text.replace(/\(\?[a-zA-Z]+\)/g, " ").replace(/\\[wWbBdDsSnrtvpP]/g, " ");
  const out: string[] = [];
  for (const raw of splitIdentifiers(cleaned).toLowerCase().split(/[^a-z0-9]+/)) {
    // Numbers count from three digits: `86_400_000` and `404` are worth matching, `2` and `48` aren't.
    if (raw.length < 3 || SEARCH_STOP.has(raw)) continue;
    if (!out.includes(raw)) out.push(raw);
  }
  return out.slice(0, max);
}

/** Tokens written as identifiers (`touchBrief`, `MAX_TOUCH`, `withIndexLock`): matched against symbol names exactly. */
export function identifiers(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const t = m[0];
    if (t.length < 3 || SEARCH_STOP.has(t.toLowerCase())) continue;
    // A plain lowercase word is an English word more often than a name; it still goes through FTS.
    if (!/[A-Z_$]/.test(t.slice(1)) && !/[0-9]/.test(t)) continue;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

/** The stems a line is checked for when an excerpt is chosen: the word itself and a crude stem. */
export function lineStems(terms: string[]): string[] {
  return [...new Set(terms.flatMap((t) => [t, t.replace(/(ings?|ed|es|s|er|ly)$/, "")]).filter((t) => t.length >= 3))];
}
