/**
 * The bridge to `@jev/core`: the portable Jev engine (TypeScript, no Racket at run time).
 *
 * The import is lazy so that the rest of sgx loads whether or not the sibling package is linked;
 * `sgx hunt` then fails with one clear line instead of the whole CLI failing to start.
 */
import type { JSONValue, QuestionSchema } from "@jev/core";
import { findApiKey } from "../semantic/jev.ts";

export type Jev = typeof import("@jev/core");
export type JevSession = typeof import("@jev/core/session");
export type JevDispatch = typeof import("@jev/core/dispatch");
export type JevProvider = typeof import("@jev/core/provider");
export type JevJournal = typeof import("@jev/core/journal-db") & typeof import("@jev/core/journal");

let loaded: Jev | null = null;
let sessions: JevSession | null = null;
let dispatch: JevDispatch | null = null;
let spine: JevProvider | null = null;
let journal: JevJournal | null = null;

export class JevUnavailable extends Error {}

/** `@jev/core`, imported once. */
export async function loadJev(): Promise<Jev> {
  if (loaded) return loaded;
  try {
    loaded = (await import("@jev/core")) as Jev;
  } catch (err) {
    throw new JevUnavailable(
      `sgx: @jev/core is not installed. It lives beside this repository at ../jev-lang/packages/jev; run 'bun install' with that checkout present (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  return loaded;
}

/** `@jev/core/session`: the clarify-and-resume helpers, imported the same lazy way. */
export async function loadJevSession(): Promise<JevSession> {
  if (sessions) return sessions;
  try {
    sessions = (await import("@jev/core/session")) as JevSession;
  } catch (err) {
    throw new JevUnavailable(`sgx: @jev/core/session is not available (${err instanceof Error ? err.message : String(err)}).`);
  }
  return sessions;
}

/** `@jev/core/dispatch`: guarded actions, budgets, idempotency claims, dry runs. */
export async function loadJevDispatch(): Promise<JevDispatch> {
  if (dispatch) return dispatch;
  try {
    dispatch = (await import("@jev/core/dispatch")) as JevDispatch;
  } catch (err) {
    throw new JevUnavailable(`sgx: @jev/core/dispatch is not available (${err instanceof Error ? err.message : String(err)}).`);
  }
  return dispatch;
}

/** `@jev/core/provider`: discovery, capability routing, exact targets, the CLI adapters. */
export async function loadJevProvider(): Promise<JevProvider> {
  if (spine) return spine;
  try {
    spine = (await import("@jev/core/provider")) as JevProvider;
  } catch (err) {
    throw new JevUnavailable(`sgx: @jev/core/provider is not available (${err instanceof Error ? err.message : String(err)}).`);
  }
  return spine;
}

/** `@jev/core/journal-db` plus the in-memory journal, which lives in `@jev/core/journal`. */
export async function loadJevJournal(): Promise<JevJournal> {
  if (journal) return journal;
  try {
    const [db, memory] = await Promise.all([import("@jev/core/journal-db"), import("@jev/core/journal")]);
    journal = { ...memory, ...db } as JevJournal;
  } catch (err) {
    throw new JevUnavailable(`sgx: @jev/core's journal is not available (${err instanceof Error ? err.message : String(err)}).`);
  }
  return journal;
}

/** What one round trip to a judge returns. */
export interface Asked {
  answers: Record<string, JSONValue>;
  model: string;
  requestId: string | null;
  /** The provider's own usage record, unchanged; null when it reported none. */
  usage: JSONValue | null;
  /** Which provider answered, when the request went through jev's routing. */
  provider?: string | null;
}

/** Anything that can answer a policy's questions. Tests pass a recorded one; there is no network. */
export interface Asker {
  readonly kind: string;
  ask(state: JSONValue, questions: Record<string, QuestionSchema>): Promise<Asked>;
}

/** TypeSafe System One, through jev's own client: one request carries every question. */
export function typesafeAsker(opts: { model?: string; apiKey?: string } = {}): Asker {
  return {
    kind: "typesafe",
    async ask(state, questions) {
      const jev = await loadJev();
      const key = opts.apiKey ?? findApiKey();
      // jev's client reads TYPESAFE_API_KEY itself; sgx also honours SGX_TYPESAFE_API_KEY.
      if (key) jev.clientSettings.apiKey = key;
      const response = await jev.jevCall(state, questions, opts.model ? { model: opts.model } : {});
      return {
        answers: (response.answers ?? {}) as Record<string, JSONValue>,
        model: response.model ?? opts.model ?? "jev-latest",
        requestId: response.requestId ?? null,
        usage: (response.usage ?? null) as JSONValue | null,
      };
    },
  };
}

/**
 * Any provider jev's spine can route to — TypeSafe, or a Claude/Codex/fx CLI when one is asked for
 * or when TypeSafe is unreachable. Exact model and effort are sent or rejected, never quietly
 * lowered, and the answer carries which provider gave it.
 */
export function routedAsker(opts: { provider?: string; model?: string; effort?: string } = {}): Asker {
  return {
    kind: opts.provider ?? "routed",
    async ask(state, questions) {
      const jev = await loadJev();
      const key = findApiKey();
      if (key) jev.clientSettings.apiKey = key;
      const result = (await jev.runPolicyProvider(state, questions, {
        provider: opts.provider ?? null,
        model: opts.model ?? null,
        effort: opts.effort ?? null,
        role: "policy",
      })) as {
        output: Record<string, JSONValue>;
        model: string | null;
        requestId: string | null;
        usage: JSONValue | null;
        target?: { provider?: { id?: string } };
      };
      return {
        answers: result.output ?? {},
        model: result.model ?? opts.model ?? "unknown",
        requestId: result.requestId ?? null,
        usage: result.usage ?? null,
        provider: result.target?.provider?.id ?? opts.provider ?? null,
      };
    },
  };
}

/** A judge that answers from a table: the offline path for tests and fixture replay. */
export function recordedAsker(answers: Record<string, JSONValue>, model = "recorded"): Asker {
  return {
    kind: "recorded",
    async ask(_state, questions) {
      const out: Record<string, JSONValue> = {};
      for (const id of Object.keys(questions)) {
        const given = answers[id];
        if (given !== undefined) out[id] = given;
      }
      return { answers: out, model, requestId: null, usage: null };
    },
  };
}

/**
 * The neutral answer for a question nobody judged: 0.5, which no `yes`/`no` threshold above 0.5
 * accepts. A facts-only hunt therefore escalates rather than asserting — and says so.
 */
export function neutralAnswers(questions: Record<string, QuestionSchema>): Record<string, JSONValue> {
  const out: Record<string, JSONValue> = {};
  for (const [id, q] of Object.entries(questions)) {
    const type = q.type === "noul-each" ? "noul" : q.type === "score-each" ? "score" : q.type;
    if (type === "noul") out[id] = { type: "noul", noul: 0.5 };
    else if (type === "score") out[id] = { type: "score", score: 0 };
    else if (type === "choice") out[id] = { type: "choice", choice: Object.keys(q.criteria ?? {})[0] ?? "", confidence: 0 };
  }
  return out;
}

/** Whether a judge can be reached at all. */
export function judgeAvailable(): boolean {
  return findApiKey() !== null;
}
