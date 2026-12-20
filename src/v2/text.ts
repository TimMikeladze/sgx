/** Word handling for v2 matching: lowercased, stemmed content words, the question without the question. */
/** Cheap suffix stemmer, applied to query and symbol terms alike so `bindings`, `binding` and `bind` meet. */
export function stem(w: string): string {
  let r = w;
  if (r.length > 4 && r.endsWith("ies")) r = `${r.slice(0, -3)}y`;
  else if (r.length > 5 && r.endsWith("sses")) r = r.slice(0, -2);
  else if (r.length > 4 && r.endsWith("es")) r = r.slice(0, -2);
  else if (r.length > 3 && r.endsWith("s") && !r.endsWith("ss")) r = r.slice(0, -1);
  if (r.length > 5 && r.endsWith("ing")) r = r.slice(0, -3);
  else if (r.length > 4 && r.endsWith("ed")) r = r.slice(0, -2);
  if (r.length > 3 && r.endsWith("e")) r = r.slice(0, -1);
  return r;
}

export const STOP = new Set(
  "how does do did is are was were the a an of to in on for and or what where which who why when work works working handle handled handles happen happens code file files does it this that with from by be get set use used using into our we i you sgx thing things have has had my me your can could should would will just also".split(" "),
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
