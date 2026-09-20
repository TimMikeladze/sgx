/** The judge's answers about one symbol, and the interface any judge implements. */

export interface Vocabulary {
  /** Concept name → one-line criteria the judge is given. */
  concepts: Map<string, string>;
  /** Where each concept came from: a universal role, or something this repository named. */
  kinds: Map<string, "role" | "repo">;
}

/** One symbol, as the judge sees it. */
export interface Subject {
  handle: string;
  qualname: string;
  kind: string;
  path: string;
  signature: string;
  doc: string;
  /** Source, already clipped to the request budget. */
  source: string;
}

export interface ConceptScore {
  concept: string;
  confidence: number;
}

/** What one judgement yields. Confidence is the provider's own, never rounded away. */
export interface Judgement {
  handle: string;
  /** Best first; the provider's probability distribution, capped by the caller. */
  concepts: ConceptScore[];
  /** 0–1 that this is a public API other modules call. */
  api: number;
  /** 0 trivial, 1 moderate, 2 dangerous, with the provider's confidence in it. */
  risk: number;
  riskConfidence: number;
  model: string;
}

export interface JudgeUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export interface JudgeResult {
  judgements: Judgement[];
  usage: JudgeUsage;
  /** Subjects the provider could not judge, with why. Never fatal: the pass continues. */
  failed: { handle: string; reason: string }[];
}

export interface JudgeOptions {
  /**
   * Called as each judgement lands, before the pass is over. A pass over a large repository takes
   * minutes; without this, nothing is on disk until the last request returns, so an interrupted run
   * loses everything it paid for and `where` stays unusable throughout (docs/routing.md).
   */
  onJudgement?(judgement: Judgement): void;
}

/** A source of judgements: the live model, or recorded responses replayed from disk. */
export interface Judge {
  readonly kind: "jev" | "fixture";
  readonly model: string;
  judge(subjects: Subject[], vocabulary: Vocabulary, opts?: JudgeOptions): Promise<JudgeResult>;
}
