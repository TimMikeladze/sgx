/** Token counts are estimates: ~4 characters per token (there is no public Claude tokenizer offline). */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

/** `240`, `1.9k`, `12k`: the compact form used in outline headers (always printed with a `~`). */
export function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return k < 10 ? `${k.toFixed(1)}k` : `${Math.round(k)}k`;
}

/** `3,812`: full digits with thousands separators, for `~3,812/4,000 tok`. */
export const fmtInt = (n: number): string => n.toLocaleString("en-US");

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
