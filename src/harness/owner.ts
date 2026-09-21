/**
 * Who answers a question: the inbox, and the proxy that keeps a run moving.
 *
 * `sgx loop` escalated and stopped. A harness that builds something cannot: a worker that asks
 * "which of these two shapes should the config take?" at three in the morning would end the run
 * over a detail nobody needed to see. So the question goes to `sgx-owner` first — a typed policy
 * that decides whether the harness may decide — and only what it calls a person's decision waits.
 *
 * Every proxied answer is written to the inbox as an assumption, with the question beside it. That
 * is the contract: the run does not stop, and nothing is hidden.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { JSONValue } from "jevlang";
import { ownerPolicy, type OwnerInput } from "../loop/policies/owner.ts";
import { runStructured } from "./agent.ts";
import { targetOf } from "./target.ts";
import type { StageContext } from "./types.ts";

/** One line of the inbox: a question, and how it was settled — or that it has not been. */
export interface InboxEntry {
  id: string;
  ts: number;
  task: string;
  question: string;
  /** `assumed` was the proxy's, `answered` a person's, `open` is waiting. */
  status: "assumed" | "answered" | "open";
  answer: string | null;
  reason: string | null;
}

export const inboxPath = (root: string, runId: string): string => join(root, ".sgx", "harness", runId, "inbox.jsonl");

export function appendInbox(root: string, runId: string, entry: Omit<InboxEntry, "ts"> & { ts?: number }): InboxEntry {
  const row: InboxEntry = { ts: Date.now(), ...entry };
  const file = inboxPath(root, runId);
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch {
    // An unwritable inbox must not stop a run; the answer still reaches the brief.
  }
  return row;
}

/** Every inbox line, oldest first, with answers folded over the questions they settle. */
export function readInbox(root: string, runId: string): InboxEntry[] {
  const file = inboxPath(root, runId);
  if (!existsSync(file)) return [];
  const byId = new Map<string, InboxEntry>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as InboxEntry;
      byId.set(row.id, { ...byId.get(row.id), ...row });
    } catch {
      // A truncated line is a lost question, not a broken inbox.
    }
  }
  return [...byId.values()].sort((a, b) => a.ts - b.ts);
}

/** The questions still waiting for a person. */
export function openQuestions(root: string, runId: string): InboxEntry[] {
  return readInbox(root, runId).filter((e) => e.status === "open");
}

/** What a proxied answer must look like. Anything else is treated as no answer at all. */
export const ANSWER_SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" }, confident: { type: "boolean" } },
  required: ["answer"],
  additionalProperties: false,
} as const;

const SYSTEM = [
  "You are standing in for the owner of a piece of software, answering one question a worker raised while doing a task.",
  "Answer in one or two sentences, as a decision the worker can act on — not advice, not options.",
  "Decide the smallest thing that unblocks the task and matches the brief. Say so plainly.",
].join(" ");

export interface Answered {
  answer: string | null;
  reason: string;
}

/**
 * Decide who answers, and — when it is the harness — answer.
 *
 * Returns `answer: null` when the question belongs to a person: the caller then puts the task in
 * the inbox and moves on to another one.
 */
export async function answerQuestion(ctx: StageContext, question: string): Promise<Answered> {
  const record = (result: Answered): Answered => {
    // Every question is written down, however it was settled: an assumption nobody can find is
    // not an assumption, it is a surprise.
    appendInbox(ctx.root, ctx.runId, {
      id: `${ctx.task.id}-${Date.now().toString(36)}`,
      task: ctx.task.id,
      question,
      status: result.answer ? "assumed" : "open",
      answer: result.answer,
      reason: result.reason,
    });
    return result;
  };
  // `gates` and `all` mean a person sees every question; only `none` proxies them.
  if (ctx.config.human !== "none") return record({ answer: null, reason: `human mode is '${ctx.config.human}'` });
  const input: OwnerInput = {
    question,
    task: `${ctx.task.title}: ${ctx.task.brief}`,
    brief: ctx.task.acceptance ?? ctx.task.brief,
    files: ctx.facts.footprint.length,
    callers: ctx.facts.callers,
    answered: ctx.answers.length,
  };
  const verdict = await ctx.ask(await ownerPolicy(), input as unknown as JSONValue);
  ctx.log("owner", { target: verdict.target, reason: verdict.reason });
  if (verdict.target !== "proxy") return record({ answer: null, reason: verdict.reason ?? "this is a decision for a person" });
  // Answering costs a provider call, so it is opt-in: a repository that has not said who stands in
  // for its owner gets the question in the inbox rather than a surprise on its bill.
  if (!ctx.config.agents.owner) return record({ answer: null, reason: "no owner agent is configured (agents.owner)" });

  const prompt = [
    `The task: ${ctx.task.title}`,
    ctx.task.brief,
    ctx.task.acceptance ? `Done means: ${ctx.task.acceptance}` : "",
    ctx.facts.stack.length ? `The stack: ${ctx.facts.stack.join(", ")}` : "",
    "",
    `The question: ${question}`,
  ]
    .filter(Boolean)
    .join("\n");
  try {
    const result = await runStructured({
      role: "owner",
      prompt,
      schema: ANSWER_SCHEMA as unknown as JSONValue,
      system: SYSTEM,
      target: targetOf(ctx.config, { role: "owner" }),
    });
    const answer = typeof result.output.answer === "string" ? result.output.answer.trim() : "";
    if (!answer) return record({ answer: null, reason: "the owner agent gave no answer" });
    return record({ answer, reason: "answered by the owner proxy" });
  } catch (err) {
    // No owner agent configured or reachable is not a crash: the question waits for a person.
    return record({ answer: null, reason: `no owner agent could answer it (${err instanceof Error ? err.message.split("\n")[0] : String(err)})` });
  }
}
