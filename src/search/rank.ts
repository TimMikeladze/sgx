/** Merging ranked lists (docs/v2/agent-speed.md). Pure, so the ranking can be tested without an index. */

export interface RankedList {
  ids: number[];
  weight: number;
}

/**
 * Weighted reciprocal rank fusion: an id scores `weight / (k + rank)` in every list it appears in,
 * summed. `k` = 60 is the usual constant; it keeps a first place in one list from outweighing a
 * strong showing in both. Ties keep the order of first appearance.
 */
export function fuse(lists: RankedList[], k = 60): Map<number, number> {
  const score = new Map<number, number>();
  for (const { ids, weight } of lists) ids.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + weight / (k + i + 1)));
  return score;
}

/** Ids by descending score. */
export function ordered(score: Map<number, number>): number[] {
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}
