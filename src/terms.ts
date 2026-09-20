/**
 * Word handling shared by the context packer's seeds and the semantic layer's concept matching.
 * It lives at the root so neither imports the other: they only agree on how a word is normalised.
 */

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
