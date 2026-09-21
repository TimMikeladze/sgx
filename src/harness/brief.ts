/**
 * The brief a worker is given: sections, composed.
 *
 * `fix()` hard-coded five of them in one template. A task that creates a file wants different ones
 * from a task that changes a covered symbol, and a repository may want its own — so a brief is a
 * list of named sections and the flow decides which are present. The code section is always
 * `packContext`'s: budgeted, ranked outwards from the seeds, and deduped across attempts through
 * the run's ledger, so attempt three is reminded of bodies rather than re-sent them.
 */
import type { Suspect } from "./locate.ts";
import type { TaskFacts, TaskSpec } from "./types.ts";

export interface BriefInput {
  task: TaskSpec;
  facts: TaskFacts;
  /** `packContext`'s text. Empty when the flow has no `context` stage. */
  context: string;
  /** What the last attempt said, and what the checks said about it. */
  previous?: { summary: string; detail: string };
  /** Where a hunt over the failing checks points now. */
  suspects?: Suspect[];
  suspectTests?: string[];
  /** Answers the owner (a person, or `sgx-owner`'s proxy) has given during this task. */
  answers?: string[];
}

export interface BriefSection {
  heading: string;
  body: string;
}

/** The sections a brief is made of, in order. Empty ones are dropped by `renderBrief`. */
export function briefSections(input: BriefInput): BriefSection[] {
  const { task, facts } = input;
  const sections: BriefSection[] = [{ heading: "What to do", body: task.brief }];
  if (task.acceptance) sections.push({ heading: "Done means", body: task.acceptance });
  if (facts.target) {
    sections.push({
      heading: "The code",
      body: [
        `The work is in ${facts.target.qualname} — ${facts.target.path}:${facts.target.line}. What follows is that symbol and what the graph says it touches, ranked; \`≡ unchanged since sent\` means you were given the body earlier in this run.`,
        "",
        input.context,
      ].join("\n"),
    });
  } else if (input.context) {
    sections.push({
      heading: "The code around this",
      body: [
        "What follows is what the graph says this work is near, ranked; `≡ unchanged since sent` means you were given the body earlier in this run.",
        "",
        input.context,
      ].join("\n"),
    });
  }
  if (task.files?.length) {
    sections.push({ heading: "Files this task owns", body: task.files.map((f) => `- ${f}`).join("\n") });
  }
  if (facts.stack.length) {
    sections.push({ heading: "The stack", body: facts.stack.join(", ") });
  }
  sections.push({
    heading: "How it is checked",
    body: facts.tests.length
      ? [...facts.tests.map((t) => `- ${t}`), "", "The harness runs these itself afterwards. Do not report success you have not seen."].join("\n")
      : "Nothing covers this work yet; add a test that fails before your change and passes after. The harness runs it itself afterwards.",
  });
  if (input.answers?.length) {
    sections.push({ heading: "Decisions already made", body: input.answers.map((a) => `- ${a}`).join("\n") });
  }
  if (input.previous) {
    sections.push({
      heading: "The last attempt failed",
      body: [input.previous.summary, "", "What the checks said:", "```", input.previous.detail, "```"].join("\n"),
    });
  }
  if (input.suspects?.length) {
    sections.push({
      heading: "Where the failure points now",
      body: [
        "A bisect over that failure ranks these, best first. The defect may not be where the brief started.",
        ...input.suspects.map((s) => `- ${(s.p * 100).toFixed(0)}%  ${s.qualname || s.handle} — ${s.path}:${s.line}  (${s.handle})`),
        ...(input.suspectTests?.length ? ["", `Tests that cover them: ${input.suspectTests.join(", ")}`] : []),
      ].join("\n"),
    });
  }
  return sections;
}

/** One line of instruction, then the sections. */
export function renderBrief(input: BriefInput): string {
  const { task, facts } = input;
  const where = facts.target ? facts.target.path : (task.files?.[0] ?? "this repository");
  const lead = task.kind === "code" || task.kind === "test" ? `Do this work in ${where}.` : `${task.title}.`;
  const body = briefSections(input)
    .filter((s) => s.body.trim())
    .map((s) => `## ${s.heading}\n${s.body}`)
    .join("\n\n");
  return `${lead}\n\n${body}`;
}
