/**
 * `sgx v2 distill` (docs/v2/design.md, "Sessions"): turn a finished agent session into at most three
 * proposed notes, so knowledge gets written without anyone stopping to write it. A model drafts them
 * from the session's intent, edits, the commands that failed before they passed, and its last
 * message; sgx keeps only notes whose kind and anchors check out, and every one lands as `proposed`
 * with the model named in `by`, for a person to accept or reject.
 */
import { tmpdir } from "node:os";
import type { Graph } from "../db/graph.ts";
import { symbolsOfFiles } from "../analysis/diff.ts";
import { KINDS, notesFor, writeNote, type Note, type NoteKind } from "./notes.ts";
import type { Session } from "./sessions.ts";

export interface Completer {
  readonly model: string;
  complete(system: string, prompt: string): Promise<string>;
}

/** The `claude` CLI in print mode: no tools, no project settings, no session saved. */
export class ClaudeCli implements Completer {
  constructor(
    readonly model = "sonnet",
    private readonly bin = "claude",
  ) {}
  async complete(system: string, prompt: string): Promise<string> {
    const args = [this.bin, "-p", "--model", this.model, "--system-prompt", system, "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--output-format", "json"];
    const proc = Bun.spawn(args, { cwd: tmpdir(), stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    let json: { result?: string; is_error?: boolean };
    try {
      json = JSON.parse(out);
    } catch {
      throw new Error(`claude exited ${code}: ${(err || out).slice(0, 300)}`);
    }
    if (json.is_error || typeof json.result !== "string") throw new Error(`claude: ${String(json.result ?? "no result").slice(0, 300)}`);
    return json.result;
  }
}

export const SYSTEM = `You turn a finished coding-agent session into notes for the next person or agent working on this repository.
Return JSON only: {"notes":[{"kind":"decision|rule|gotcha|concept|question","title":"…","body":"…","anchors":["…"]}]}.
Write at most three notes, and only what someone could not learn by reading the code:
- decision: a choice made in the session, the alternative rejected, and why
- gotcha: something that failed or surprised the agent, what caused it, how it was fixed
- rule: something the change relies on that must stay true
- question: something the session left for a person to decide
Titles are one plain sentence. Bodies are under 80 words, specific, no praise. Anchors must be copied from the ALLOWED ANCHORS list.
Skip anything already covered by an EXISTING NOTE. If nothing is worth keeping, return {"notes":[]}.`;

export interface Draft {
  kind: NoteKind;
  title: string;
  body: string;
  anchors: string[];
}

const MAX_NOTES = 3;
const MAX_SYMBOLS = 60;

/** What the model sees: the session in a page, the anchors it may use, and what is already written. */
export function distillPrompt(graph: Graph, s: Session, notes: Note[]): { prompt: string; allowed: Set<string> } {
  const paths = s.edited.map((e) => e.path).filter((p) => !p.startsWith(".sgx/"));
  const symbols = symbolsOfFiles(graph, paths)
    .filter((x) => !["module", "key", "section", "element", "selector", "property"].includes(x.kind))
    .slice(0, MAX_SYMBOLS);
  const allowed = new Set([...paths, ...symbols.map((x) => `${x.path}#${x.qualname}`)]);
  // A failure followed later by a pass of the same kind is where a gotcha usually is.
  const commands = s.commands
    .filter((c) => c.kind !== "other" || !c.ok)
    .slice(-30)
    .map((c) => `${c.ok ? "ok    " : "FAILED"} ${c.cmd.split("\n")[0]!.slice(0, 160)}`);
  const prompts = s.events
    .filter((e) => e.kind === "prompt")
    .slice(0, 12)
    .map((e) => `- ${e.text.replace(/\s+/g, " ").slice(0, 300)}`);
  // Notes on the edited files first, then every other title, so a repeat elsewhere is still caught.
  const own = notes.filter((n) => n.source === "note" && n.status !== "retired");
  const near = new Set(paths.flatMap((p) => notesFor(own, p)));
  const existing = [...new Set([...near, ...own.filter((n) => !near.has(n))].slice(0, 60).map((n) => `- ${n.kind}: ${n.title}`))];
  const prompt = [
    `SESSION: ${s.agent}${s.branch ? ` on ${s.branch}` : ""}, ${s.prompts} prompts, ${s.edited.length} files edited`,
    "",
    "PROMPTS:",
    ...prompts,
    "",
    "FILES EDITED:",
    ...paths.slice(0, 40).map((p) => `- ${p}`),
    "",
    "TESTS, CHECKS AND FAILED COMMANDS, in order:",
    ...(commands.length ? commands : ["(none)"]),
    "",
    "LAST MESSAGE:",
    s.outcome.slice(0, 2500) || "(none)",
    "",
    "ALLOWED ANCHORS:",
    ...[...allowed].map((a) => `- ${a}`),
    "",
    "EXISTING NOTES:",
    ...(existing.length ? existing : ["(none)"]),
  ].join("\n");
  return { prompt, allowed };
}

/** The model's notes that are well formed, capped, with anchors outside the allowed set dropped. */
export function parseDrafts(text: string, allowed: Set<string>): { drafts: Draft[]; rejected: string[] } {
  const rejected: string[] = [];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return { drafts: [], rejected: ["the model did not return JSON"] };
  let parsed: { notes?: unknown };
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return { drafts: [], rejected: ["the model returned malformed JSON"] };
  }
  const drafts: Draft[] = [];
  for (const raw of Array.isArray(parsed.notes) ? parsed.notes : []) {
    const n = raw as Record<string, unknown>;
    const kind = String(n.kind ?? "") as NoteKind;
    const title = String(n.title ?? "").trim();
    if (!KINDS.includes(kind)) {
      rejected.push(`unknown kind "${kind}" for "${title}"`);
      continue;
    }
    if (!title || title.length > 200) {
      rejected.push("a note without a usable title");
      continue;
    }
    const anchors = (Array.isArray(n.anchors) ? n.anchors.map(String) : []).filter((a) => {
      if (allowed.has(a)) return true;
      rejected.push(`anchor ${a} on "${title}" is not a file or symbol the session touched`);
      return false;
    });
    if (drafts.length >= MAX_NOTES) {
      rejected.push(`"${title}": more than ${MAX_NOTES} notes`);
      continue;
    }
    drafts.push({ kind, title, body: String(n.body ?? "").trim(), anchors });
  }
  return { drafts, rejected };
}

export interface DistillResult {
  drafts: Draft[];
  written: Note[];
  rejected: string[];
  model: string;
}

export async function distill(graph: Graph, s: Session, notes: Note[], model: Completer, opts: { dryRun?: boolean; now?: Date } = {}): Promise<DistillResult> {
  if (!s.edited.length && !s.outcome) return { drafts: [], written: [], rejected: ["the session edited nothing and left no final message"], model: model.model };
  const { prompt, allowed } = distillPrompt(graph, s, notes);
  const { drafts, rejected } = parseDrafts(await model.complete(SYSTEM, prompt), allowed);
  const day = (opts.now ?? new Date()).toISOString().slice(0, 10);
  const titles = new Set(notes.map((n) => n.title.toLowerCase()));
  const written: Note[] = [];
  for (const d of drafts) {
    if (titles.has(d.title.toLowerCase())) {
      rejected.push(`"${d.title}" already exists`);
      continue;
    }
    if (opts.dryRun) continue;
    written.push(writeNote(graph.root, graph, { ...d, by: `${s.agent} ${s.id.slice(0, 8)}, drafted by ${model.model} ${day}`, status: "proposed" }, opts.now).note);
  }
  return { drafts, written, rejected, model: model.model };
}
