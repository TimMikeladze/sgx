/**
 * Running a probe as a guarded action.
 *
 * A probe runs the repository's tests, which is a side effect, and the loop chooses it without
 * asking anyone. `@jev/core/dispatch` already owns that problem: a declared action with a budget, a
 * cooldown, an idempotency claim and a durable journal. Using it instead of a bare call means
 *
 * - the same probe at the same epoch is never run twice, across processes (`duplicate`);
 * - a runaway loop stops at a budget instead of the repository's patience (`over-budget`);
 * - `--dry-run` is the dispatcher's, not a branch in the loop.
 *
 * The journal is its own SQLite file under `.sgx/`, driven through bun:sqlite, so it survives a
 * re-index and never shares a connection with the graph.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Dispatcher, Outcome } from "@jev/core/dispatch";
import type { CompiledPolicy, Decision, JSONValue } from "@jev/core";
import { SGX_DIR } from "../db/graph.ts";
import type { Probe } from "./bisect.ts";
import type { ProbeRun, ProbeRunner } from "./hunt.ts";
import { loadJevDispatch, loadJevJournal } from "./jev.ts";

export const JOURNAL_FILE = join(SGX_DIR, "journal.db");
/** Probe runs allowed per window, and the window. A hunt is bounded by rounds; this bounds a day. */
export const PROBE_BUDGET = { max: 240, per: 24 * 60 * 60 };
/**
 * Worker runs allowed per day. A worker is the most expensive thing this loop does — a frontier
 * model with write access to a worktree — so it is the action that most needs a ceiling, not the
 * least. One attempt of a three-attempt loop is one claim.
 */
export const WORKER_BUDGET = { max: 40, per: 24 * 60 * 60 };

export interface ProbeDispatch {
  dispatcher: Dispatcher;
  /** Run the decision the verdict policy returned. */
  run(state: JSONValue, decision: Decision, probe: Probe, epoch: number): Promise<Outcome>;
  close(): void;
}

/** A `SqlDriver` over bun:sqlite: the same database stack the rest of sgx uses. */
export function bunDriver(db: Database) {
  return {
    query(sql: string, params: unknown[] = []) {
      return db.query(sql).all(...(params as never[])) as Record<string, unknown>[];
    },
    transaction<T>(thunk: () => T): T {
      // BEGIN IMMEDIATE is what the journal's budget claim needs; bun:sqlite's `transaction`
      // wrapper gives exactly that when asked for `immediate`.
      return db.transaction(thunk).immediate();
    },
    close() {
      db.close();
    },
  };
}

export interface ProbeDispatchOptions {
  dryRun?: boolean;
  /** In-memory journal: no file, nothing shared. Tests use it. */
  memory?: boolean;
  budget?: { max: number; per: number };
}

/**
 * A dispatcher whose one action is `probe`. The policy declares the action's shape, so the
 * dispatcher checks the parameters it is handed before anything runs.
 */
export async function makeProbeDispatcher(
  root: string,
  policy: CompiledPolicy,
  runner: ProbeRunner,
  opts: ProbeDispatchOptions = {},
): Promise<ProbeDispatch> {
  const dispatch = await loadJevDispatch();
  const journals = await loadJevJournal();
  let db: Database | null = null;
  let journal: ReturnType<typeof journals.memoryJournal>;
  if (opts.memory) {
    journal = journals.memoryJournal();
  } else {
    const file = join(root, JOURNAL_FILE);
    mkdirSync(dirname(file), { recursive: true });
    db = new Database(file, { create: true });
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA busy_timeout = 5000");
    journal = journals.dbJournal(bunDriver(db), { dialect: "sqlite", prefix: "sgx_" });
  }

  // The probe the loop chose is carried on the call, not looked up here: the handler runs what the
  // decision names and nothing else.
  let pending: Probe | null = null;
  const handler = dispatch.actHandler(async (params: Record<string, JSONValue> & { idempotencyKey: string | null }) => {
    const probe = pending;
    if (!probe || probe.id !== params.id) throw new Error(`probe ${String(params.id)} was not the one the loop chose`);
    return (await runner(probe)) as unknown as JSONValue;
  });

  const budget = opts.budget ?? PROBE_BUDGET;
  const dispatcher = dispatch.makeDispatcher(
    { probe: handler },
    {
      policy,
      // `accept` and `review` are what the hunt tells a person; only `probe` is something this
      // process does, so only `probe` needs a handler.
      policyTargets: ["probe"],
      journal,
      dryRun: opts.dryRun ?? false,
      budgets: [dispatch.budget("probe-runs", { max: budget.max, per: budget.per })],
    },
  );

  return {
    dispatcher,
    async run(state, decision, probe, epoch) {
      pending = probe;
      try {
        // The claim key is the probe at this epoch: the same test, over the same code, is the same
        // observation — worth reusing, never worth running twice.
        return await dispatch.dispatch(dispatcher, state, decision, { key: `${epoch}:${probe.id}` });
      } finally {
        pending = null;
      }
    },
    close() {
      db?.close();
    },
  };
}

/** The `ProbeRun` an outcome carries, whether it ran now or came back from the journal. */
export function runOf(outcome: Outcome, probe: Probe): ProbeRun | null {
  const result = outcome.result as ProbeRun | null;
  if (result && typeof result === "object" && typeof result.failed === "boolean") {
    return { ...result, covers: probe.covers, kind: probe.kind };
  }
  return null;
}

/** The worker action, declared where the worker lives rather than in a policy that decides nothing. */
export const WORK_ACTION = {
  work: {
    doc: "Run one worker agent over a brief, in a worktree it may edit.",
    params: {
      brief: { type: "string" },
      directory: { type: "string" },
      tier: { type: "one-of", values: ["light", "standard", "deep"] },
    },
  },
} as const;

/** The `act work` decision the loop dispatches. Its parameters are checked before anything runs. */
export const workDecision = (params: { brief: string; directory: string; tier: string }): Decision =>
  ({
    action: "act", target: "work", data: params, reason: null, proposed: null, steps: [], evidence: [], readings: [],
    rule: null, clause: null, source: null, line: null, file: null, model: null, provider: null,
    requested_model: null, requested_effort: null, effective_effort: null, request_id: null, stage: null,
  }) as unknown as Decision;

/**
 * The same guard, for the worker: a budget over the day and a claim per attempt, so an interrupted
 * loop resumed against the same commit does not pay a frontier model twice for the same edit.
 *
 * A worker is the most expensive thing this loop does, which makes it the action that most needs a
 * ceiling — not the least. No policy is involved: routing decides the tier, this decides nothing,
 * it only guards.
 */
export async function makeWorkerDispatcher(
  root: string,
  work: (brief: string, directory: string, tier: string) => Promise<JSONValue>,
  opts: ProbeDispatchOptions = {},
): Promise<{ run(state: JSONValue, decision: Decision, key: string): Promise<Outcome>; close(): void }> {
  const dispatch = await loadJevDispatch();
  const journals = await loadJevJournal();
  let db: Database | null = null;
  let journal: ReturnType<typeof journals.memoryJournal>;
  if (opts.memory) {
    journal = journals.memoryJournal();
  } else {
    const file = join(root, JOURNAL_FILE);
    mkdirSync(dirname(file), { recursive: true });
    db = new Database(file, { create: true });
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA busy_timeout = 5000");
    journal = journals.dbJournal(bunDriver(db), { dialect: "sqlite", prefix: "sgx_" });
  }
  const budget = opts.budget ?? WORKER_BUDGET;
  const handler = dispatch.actHandler(async (params: Record<string, JSONValue>) =>
    work(String(params.brief ?? ""), String(params.directory ?? ""), String(params.tier ?? "standard")),
  );
  const dispatcher = dispatch.makeDispatcher(
    { work: handler },
    {
      actions: WORK_ACTION as unknown as Record<string, JSONValue>,
      journal,
      dryRun: opts.dryRun ?? false,
      budgets: [dispatch.budget("worker-runs", { max: budget.max, per: budget.per })],
    },
  );
  return {
    run: (state, decision, key) => dispatch.dispatch(dispatcher, state, decision, { key }),
    close: () => db?.close(),
  };
}
