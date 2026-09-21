/**
 * B1: one generated sentence per concept and per directory, served in context packs only
 * (docs/superpowers/plans/2026-09-21-second-model-proposal.md §2). Written by the narrator from the
 * members' signatures, docs and a few bodies; stored with the member-set hash it was written from,
 * so a summary whose members changed is hidden, never served stale. Always rendered with a
 * `generated: <model> <date>` label: it is an inference, not a fact the source states.
 */
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type { Graph } from "../db/graph.ts";
import { Sources } from "../render/symbols.ts";
import { pool } from "./jev.ts";
import { priced, type Narrator } from "./narrator.ts";
import { ELIGIBLE_WHERE, MIN_CONFIDENCE, listConcepts } from "./store.ts";

/** Directories need this many code files to be worth a sentence, as repository concepts do. */
const MIN_DIR_FILES = 3;
/** Members listed per subject, best first; the rest are only counted. */
const LISTED_MEMBERS = 30;
/** Members whose body is shown, clipped. */
const BODIES = 3;
const BODY_CHARS = 700;
const MAX_TOKENS = 120;
/** A 30-word sentence, for estimates: measured 3,341 output tokens over 74 summaries (~45 each). */
const EXPECTED_OUTPUT_TOKENS = 50;
/** Requests in flight. A summary pass is tens of calls, so this is about politeness, not speed. */
const CONCURRENCY = 4;

export const SUMMARY_SYSTEM =
  "You summarise one part of a codebase for a developer tool. In one sentence of at most 30 words, say what this code is responsible for and how it does it. " +
  "Use only what the listed symbols show, and name only symbols that are listed. Plain text: no preamble, no markdown, no quotes.";

interface Member {
  handle: string;
  qualname: string;
  kind: string;
  path: string;
  signature: string;
  doc: string;
  bodyHash: string;
  startByte: number;
  endByte: number;
}

export interface SummarySubject {
  /** `concept:<name>` or `dir:<path>`. */
  subject: string;
  kind: "concept" | "dir";
  name: string;
  detail: string;
  members: Member[];
  /** Hash of the member set — handles and body hashes — the summary is valid for. */
  hash: string;
}

const MEMBER_COLUMNS = "s.handle, coalesce(nullif(s.qualname, ''), s.name) AS qualname, s.kind, f.path, s.signature, s.doc, s.body_hash AS bodyHash, s.start_byte AS startByte, s.end_byte AS endByte";

const memberHash = (members: Member[]): string =>
  createHash("sha1")
    .update(members.map((m) => `${m.handle}:${m.bodyHash}`).sort().join("\n"))
    .digest("hex")
    .slice(0, 16);

function conceptMembers(graph: Graph, concept: string): Member[] {
  return graph
    .stmt<Member, [string, number]>(
      `SELECT ${MEMBER_COLUMNS} FROM symbol_concepts sc JOIN symbols s ON s.id = sc.symbol_id JOIN files f ON f.id = s.file_id
       WHERE sc.concept = ? AND sc.confidence >= ? ORDER BY sc.confidence DESC, f.path, s.start_line`,
    )
    .all(concept, MIN_CONFIDENCE);
}

function dirMembers(graph: Graph): Map<string, Member[]> {
  const rows = graph
    .stmt<Member, []>(`SELECT ${MEMBER_COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id WHERE ${ELIGIBLE_WHERE} ORDER BY f.path, s.start_line`)
    .all();
  const byDir = new Map<string, Member[]>();
  for (const r of rows) {
    const d = dirname(r.path);
    if (d === ".") continue;
    let list = byDir.get(d);
    if (!list) byDir.set(d, (list = []));
    list.push(r);
  }
  for (const [d, list] of byDir) if (new Set(list.map((m) => m.path)).size < MIN_DIR_FILES) byDir.delete(d);
  return byDir;
}

/** Every subject a summary can be written for: concepts in use, then directories with enough files. */
export function summarySubjects(graph: Graph): SummarySubject[] {
  const out: SummarySubject[] = [];
  for (const c of listConcepts(graph, { used: true })) {
    const members = conceptMembers(graph, c.name);
    if (members.length > 0) out.push({ subject: `concept:${c.name}`, kind: "concept", name: c.name, detail: c.detail, members, hash: memberHash(members) });
  }
  for (const [d, members] of [...dirMembers(graph)].sort(([a], [b]) => (a < b ? -1 : 1))) {
    out.push({ subject: `dir:${d}`, kind: "dir", name: d, detail: `code under ${d}/`, members, hash: memberHash(members) });
  }
  return out;
}

/** The narrator's input for one subject: its members' names, signatures and docs, and a few bodies. */
export function summaryPrompt(s: SummarySubject, sources: Sources): string {
  const head = s.kind === "concept" ? `Concept "${s.name}" (${s.detail}), ${s.members.length} symbols.` : `Directory ${s.name}/, ${s.members.length} symbols.`;
  const listed = s.members.slice(0, LISTED_MEMBERS).map((m) => {
    const doc = m.doc ? `\n  doc: ${m.doc.replace(/\s+/g, " ").slice(0, 200)}` : "";
    return `- ${m.qualname} (${m.kind}, ${m.path})\n  ${m.signature.replace(/\s+/g, " ").slice(0, 200)}${doc}`;
  });
  const bodies = s.members.slice(0, BODIES).map((m) => {
    const file = sources.get(m.path);
    const body = file ? file.buf.subarray(m.startByte, m.endByte).toString("utf8") : "";
    return `--- ${m.qualname}\n${body.length > BODY_CHARS ? `${body.slice(0, BODY_CHARS)}\n…` : body}`;
  });
  return [head, "", "Symbols:", ...listed, ...(s.members.length > LISTED_MEMBERS ? [`… and ${s.members.length - LISTED_MEMBERS} more`] : []), "", "Bodies of the first few:", ...bodies].join("\n");
}

export interface StoredSummary {
  subject: string;
  text: string;
  model: string;
  ts: number;
}

/** Subjects whose stored summary is missing or was written from a different member set. */
export function pendingSummaries(graph: Graph, opts: { force?: boolean } = {}): SummarySubject[] {
  const stored = new Map(graph.stmt<{ subject: string; source_hash: string }, []>("SELECT subject, source_hash FROM summaries").all().map((r) => [r.subject, r.source_hash]));
  return summarySubjects(graph).filter((s) => opts.force || stored.get(s.subject) !== s.hash);
}

export interface SummaryEstimate {
  subjects: number;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

/** What a pass would cost, from the prompts it would send (~4 characters a token). An estimate. */
export function estimateSummaries(graph: Graph, opts: { force?: boolean; limit?: number } = {}): SummaryEstimate {
  const sources = new Sources(graph.root);
  const pending = pendingSummaries(graph, opts).slice(0, opts.limit ?? Infinity);
  const inputTokens = pending.reduce((n, s) => n + Math.ceil((SUMMARY_SYSTEM.length + summaryPrompt(s, sources).length) / 4), 0);
  const outputTokens = pending.length * EXPECTED_OUTPUT_TOKENS;
  return { subjects: pending.length, inputTokens, outputTokens, usd: priced(inputTokens, outputTokens) };
}

export interface SummaryPassResult {
  subjects: number;
  sent: number;
  written: number;
  failed: { subject: string; reason: string }[];
  model: string;
  inputTokens: number;
  outputTokens: number;
  usd: number;
  ms: number;
}

/**
 * Write every pending summary. Each lands on disk as it returns, so an interrupted pass keeps
 * what it paid for and a re-run sends only what is still pending.
 */
export async function summarize(
  graph: Graph,
  narrator: Narrator,
  opts: { force?: boolean; limit?: number; now?: () => number; onProgress?(p: { written: number; sent: number }): void } = {},
): Promise<SummaryPassResult> {
  const t0 = performance.now();
  const all = summarySubjects(graph).length;
  const pending = pendingSummaries(graph, opts).slice(0, opts.limit ?? Infinity);
  const sources = new Sources(graph.root);
  const put = graph.stmt("INSERT OR REPLACE INTO summaries (subject, source_hash, text, model, ts, input_tokens, output_tokens, usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const failed: SummaryPassResult["failed"] = [];
  let written = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let usd = 0;
  let model = narrator.model;
  await pool(pending, CONCURRENCY, async (s) => {
    try {
      const r = await narrator.narrate({ key: `summary:${s.subject}:${s.hash}`, system: SUMMARY_SYSTEM, prompt: summaryPrompt(s, sources), maxTokens: MAX_TOKENS });
      if (!r.text) throw new Error("empty summary");
      put.run(s.subject, s.hash, r.text.replace(/\s+/g, " "), r.model, (opts.now ?? Date.now)(), r.inputTokens, r.outputTokens, r.usd);
      model = r.model;
      written++;
      inputTokens += r.inputTokens;
      outputTokens += r.outputTokens;
      usd += r.usd;
      opts.onProgress?.({ written, sent: pending.length });
    } catch (err) {
      failed.push({ subject: s.subject, reason: err instanceof Error ? err.message : String(err) });
    }
  });
  return { subjects: all, sent: pending.length, written, failed, model, inputTokens, outputTokens, usd, ms: performance.now() - t0 };
}

/** One subject as it stands now, computed alone: what a pack needs, without walking every concept. */
function currentSubject(graph: Graph, subject: string): SummarySubject | null {
  const at = subject.indexOf(":");
  const [kind, name] = [subject.slice(0, at), subject.slice(at + 1)];
  let members: Member[];
  if (kind === "concept") members = conceptMembers(graph, name);
  else if (kind === "dir") {
    members = graph
      .stmt<Member, [string, string]>(
        `SELECT ${MEMBER_COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE ${ELIGIBLE_WHERE} AND f.path LIKE ? ESCAPE '\\' AND f.path NOT LIKE ? ESCAPE '\\' ORDER BY f.path, s.start_line`,
      )
      .all(`${likeEscape(name)}/%`, `${likeEscape(name)}/%/%`);
    if (new Set(members.map((m) => m.path)).size < MIN_DIR_FILES) return null;
  } else return null;
  return members.length > 0 ? { subject, kind, name, detail: "", members, hash: memberHash(members) } : null;
}

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * The stored summaries of these subjects that are still true to their members. A summary whose
 * member set changed since it was written is hidden: stale inference is worse than none.
 */
export function freshSummaries(graph: Graph, subjects: string[]): StoredSummary[] {
  const get = graph.stmt<StoredSummary & { source_hash: string }, [string]>("SELECT subject, text, model, ts, source_hash FROM summaries WHERE subject = ?");
  return subjects.flatMap((subject) => {
    const row = get.get(subject);
    return row && currentSubject(graph, subject)?.hash === row.source_hash ? [{ subject: row.subject, text: row.text, model: row.model, ts: row.ts }] : [];
  });
}

export const countSummaries = (graph: Graph): number => graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM summaries").get()!.n;

/** One summary as a pack line, labelled for what it is. */
export function renderSummary(s: StoredSummary): string {
  const [kind, name] = [s.subject.slice(0, s.subject.indexOf(":")), s.subject.slice(s.subject.indexOf(":") + 1)];
  return `${kind === "dir" ? `${name}/` : `concept ${name}`}: ${s.text} (generated: ${s.model} ${new Date(s.ts).toISOString().slice(0, 10)})`;
}
