/**
 * The live judge: TypeSafe's System One endpoint. One request per symbol carries every question, so
 * a symbol costs one round trip (~250 ms measured), and the `choice` answer's probability
 * distribution gives the whole concept ranking without a second question.
 */
import type { Judge, JudgeOptions, JudgeResult, Judgement, JudgeUsage, Subject, Vocabulary } from "./types.ts";

export const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_MODEL = "jev-latest";
export const TOKEN_ENV = ["SGX_TYPESAFE_API_KEY", "TYPESAFE_API_KEY"] as const;

/** Source sent per symbol. Enough to judge by, small enough to keep a request cheap. */
const SOURCE_BUDGET = 1600;
/**
 * Requests in flight. One symbol is one request, so this is the only throughput knob there is, and
 * a pass over a few thousand symbols is entirely bounded by it. Retries already absorb a 429, so
 * the cost of aiming too high is a backoff, not a failed pass.
 */
export const DEFAULT_CONCURRENCY = 16;
/** Concepts kept from the `choice` distribution. */
export const KEPT_CONCEPTS = 5;
const RETRIES = 2;
const RISK_LEVELS = ["trivial", "moderate", "dangerous"];

export class JudgeError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** `$SGX_TYPESAFE_API_KEY`, else `$TYPESAFE_API_KEY`. Never logged or stored. */
export function findApiKey(): string | null {
  for (const name of TOKEN_ENV) {
    const key = process.env[name]?.trim();
    if (key) return key;
  }
  return null;
}

export function requireApiKey(): string {
  const key = findApiKey();
  if (!key) throw new JudgeError(`no TypeSafe API key. sgx looked at ${TOKEN_ENV.map((e) => `$${e}`).join(" and ")}. Get one at https://console.typesafe.ai/keys.`);
  return key;
}

const clip = (text: string, max = SOURCE_BUDGET): string => (text.length <= max ? text : `${text.slice(0, max)}\n… ${text.length - max} more characters`);

export interface JevOptions {
  apiKey?: string;
  model?: string;
  endpoint?: string;
  /** Requests in flight. One symbol is one request, so this is the throughput knob. */
  concurrency?: number;
  fetch?: FetchLike;
  backoffMs?: number;
}

export interface Answer {
  choice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
  noul?: number;
  score?: number;
}

/** Run `task` over `items` with at most `limit` in flight, preserving order. */
export async function pool<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await task(items[i]!);
  });
  await Promise.all(workers);
  return out;
}

export class JevJudge implements Judge {
  readonly kind = "jev" as const;
  readonly model: string;
  private usage: JudgeUsage = { requests: 0, inputTokens: 0, outputTokens: 0 };

  constructor(private readonly opts: JevOptions = {}) {
    this.model = opts.model ?? DEFAULT_MODEL;
  }

  private body(subject: Subject, vocabulary: Vocabulary): string {
    return JSON.stringify({
      model: this.model,
      state: {
        path: subject.path,
        symbol: subject.qualname || subject.handle,
        kind: subject.kind,
        signature: subject.signature,
        doc: subject.doc,
        code: clip(subject.source),
      },
      questions: {
        concept: {
          type: "choice",
          instructions: "Which concept best describes what this code is responsible for? Judge the code, not the file it sits in.",
          criteria: Object.fromEntries(vocabulary.concepts),
        },
        api: { type: "noul", instructions: "Is this a public API that other modules or packages would call directly?" },
        risk: { type: "score", instructions: "How risky is changing this code for the rest of the system?", criteria: RISK_LEVELS },
      },
    });
  }

  /** One System One request with arbitrary questions; `judge` and the edge pass both go through it. */
  async ask(state: unknown, questions: Record<string, unknown>): Promise<{ answers: Record<string, Answer>; model: string }> {
    return this.request(JSON.stringify({ model: this.model, state, questions }));
  }

  /** What the transport has spent so far. */
  get spent(): JudgeUsage {
    return { ...this.usage };
  }

  private async request(body: string): Promise<{ answers: Record<string, Answer>; model: string }> {
    const doFetch = this.opts.fetch ?? fetch;
    const endpoint = this.opts.endpoint ?? ENDPOINT;
    const key = this.opts.apiKey ?? requireApiKey();
    let last: JudgeError | undefined;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      if (attempt > 0) await Bun.sleep((this.opts.backoffMs ?? 600) * 2 ** (attempt - 1));
      let res: Response;
      try {
        res = await doFetch(endpoint, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": "sgx" }, body });
      } catch (err) {
        last = new JudgeError(`cannot reach ${endpoint}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (res.status === 401) throw new JudgeError("TypeSafe rejected the API key (401).", 401);
      if (res.status === 422) throw new JudgeError(`TypeSafe rejected the request (422): ${(await res.text()).slice(0, 300)}`, 422);
      if (res.status === 429 || res.status === 529 || res.status >= 500) {
        last = new JudgeError(`TypeSafe returned ${res.status}`, res.status);
        continue;
      }
      if (!res.ok) throw new JudgeError(`TypeSafe returned ${res.status}`, res.status);
      const json = (await res.json().catch(() => null)) as { answers?: Record<string, Answer>; model?: string; usage?: { input_tokens?: number; output_tokens?: number } } | null;
      if (!json?.answers) throw new JudgeError("TypeSafe returned no answers", res.status);
      this.usage.requests++;
      this.usage.inputTokens += json.usage?.input_tokens ?? 0;
      this.usage.outputTokens += json.usage?.output_tokens ?? 0;
      return { answers: json.answers, model: json.model ?? this.model };
    }
    throw last ?? new JudgeError("the request failed");
  }

  async judge(subjects: Subject[], vocabulary: Vocabulary, opts: JudgeOptions = {}): Promise<JudgeResult> {
    const failed: JudgeResult["failed"] = [];
    const results = await pool(subjects, this.opts.concurrency ?? DEFAULT_CONCURRENCY, async (subject) => {
      try {
        const { answers, model } = await this.request(this.body(subject, vocabulary));
        const judgement = toJudgement(subject.handle, answers, model, vocabulary);
        opts.onJudgement?.(judgement);
        return judgement;
      } catch (err) {
        // A 401 or 422 is the whole pass failing; anything else is one symbol we skip and report.
        if (err instanceof JudgeError && (err.status === 401 || err.status === 422)) throw err;
        failed.push({ handle: subject.handle, reason: err instanceof Error ? err.message : String(err) });
        return null;
      }
    });
    return { judgements: results.filter((j): j is Judgement => j !== null), usage: { ...this.usage }, failed };
  }
}

/** One System One response for one symbol, as rows. Unknown concept names are dropped, not invented. */
export function toJudgement(handle: string, answers: Record<string, Answer>, model: string, vocabulary: Vocabulary): Judgement {
  const choice = answers.concept ?? {};
  const distribution = Object.entries(choice.probabilities ?? {})
    .filter(([name]) => vocabulary.concepts.has(name))
    .map(([concept, confidence]) => ({ concept, confidence: Number(confidence) || 0 }))
    .sort((a, b) => b.confidence - a.confidence || (a.concept < b.concept ? -1 : 1));
  // With no distribution, the argmax is still an answer worth keeping.
  const concepts = distribution.length > 0
    ? distribution.slice(0, KEPT_CONCEPTS).filter((c) => c.confidence > 0)
    : choice.choice && vocabulary.concepts.has(choice.choice)
      ? [{ concept: choice.choice, confidence: choice.confidence ?? 0 }]
      : [];
  return {
    handle,
    concepts,
    api: Number(answers.api?.noul ?? 0) || 0,
    risk: Number(answers.risk?.score ?? 0) || 0,
    riskConfidence: Number(answers.risk?.confidence ?? 0) || 0,
    model,
  };
}
