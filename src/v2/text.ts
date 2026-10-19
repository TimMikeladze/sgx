/** Word handling for v2 matching: lowercased, stemmed content words, the question without the question. */
import { stem } from "../terms.ts";

export const STOP = new Set(
  "how does do did is are was were the a an of to in on for and or what where which who why when work works working handle handled handles happen happens code file files does it this that with from by be get set use used using into our we i you sgx thing things".split(" "),
);

/** Lowercased, stemmed content words: the question without the question. */
export function words(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (raw.length < 3 || STOP.has(raw)) continue;
    const w = stem(raw);
    if (!out.includes(w)) out.push(w);
  }
  return out;
}
