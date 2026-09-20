/**
 * Recorded judgements, replayed from disk instead of calling the model: `$SGX_SEMANTIC_FIXTURE`,
 * else `<root>/.sgx/semantic.json`. This is how the tests run without a key or a network, and how a
 * demo is pinned. `bun run scripts/record-semantic.ts` writes one from a real run.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SGX_DIR } from "../db/graph.ts";
import type { Judge, JudgeResult, Judgement, Subject, Vocabulary, JudgeOptions } from "./types.ts";

export const FIXTURE_FILE = "semantic.json";

export function fixturePath(root: string): string {
  return process.env.SGX_SEMANTIC_FIXTURE || join(root, SGX_DIR, FIXTURE_FILE);
}

const num = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);

function toJudgement(v: unknown): Judgement | null {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const handle = str(o.handle);
  if (!handle) return null;
  const concepts = (Array.isArray(o.concepts) ? o.concepts : [])
    .map((c) => {
      const e = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
      return { concept: str(e.concept), confidence: num(e.confidence) };
    })
    .filter((c) => c.concept !== "");
  return { handle, concepts, api: num(o.api), risk: num(o.risk), riskConfidence: num(o.riskConfidence), model: str(o.model, "fixture") };
}

export class FixtureJudge implements Judge {
  readonly kind = "fixture" as const;
  readonly model: string;
  private readonly byHandle: Map<string, Judgement>;
  /** Recorded edge verdicts keyed `src\0dst\0kind`, for the precision pass. */
  readonly recorded: Map<string, number>;

  constructor(file: string) {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { model?: string; judgements?: unknown[]; edges?: unknown[] };
    const judgements = (Array.isArray(raw.judgements) ? raw.judgements : []).map(toJudgement).filter((j): j is Judgement => j !== null);
    this.model = str(raw.model, "fixture");
    this.byHandle = new Map(judgements.map((j) => [j.handle, j]));
    this.recorded = new Map(
      (Array.isArray(raw.edges) ? raw.edges : []).map((e) => {
        const o = (typeof e === "object" && e !== null ? e : {}) as Record<string, unknown>;
        return [`${str(o.srcHandle)}\0${str(o.dstHandle)}\0${str(o.kind)}`, num(o.verdict)] as const;
      }),
    );
  }

  async judge(subjects: Subject[], vocabulary: Vocabulary, opts: JudgeOptions = {}): Promise<JudgeResult> {
    const judgements: Judgement[] = [];
    const failed: JudgeResult["failed"] = [];
    for (const s of subjects) {
      const j = this.byHandle.get(s.handle);
      // A recorded judgement only counts for concepts this repository's vocabulary still has.
      if (j) {
        const judgement = { ...j, concepts: j.concepts.filter((c) => vocabulary.concepts.has(c.concept)) };
        judgements.push(judgement);
        opts.onJudgement?.(judgement);
      }
      else failed.push({ handle: s.handle, reason: "not in the recorded judgements" });
    }
    return { judgements, usage: { requests: 0, inputTokens: 0, outputTokens: 0 }, failed };
  }
}

export function fixtureJudge(root: string): FixtureJudge | null {
  const file = fixturePath(root);
  return existsSync(file) ? new FixtureJudge(file) : null;
}
