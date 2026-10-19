/**
 * Saved reviews (docs/v2/graph.md): a review packet with a verdict, written to `.sgx/reviews/` and
 * committed with the change, so why a change was accepted stays beside the code it covered.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { allowInSgxGitignore, parseFrontMatter, slugify } from "./notes.ts";
import { renderReview, type ReviewPacket } from "./review.ts";

export const REVIEWS_DIR = ".sgx/reviews";
export const VERDICTS = ["approved", "changes", "comment"] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface SavedReview {
  slug: string;
  file: string;
  title: string;
  verdict: Verdict;
  by: string;
  created: string;
  base: string;
  head: string;
  branch: string;
  areas: string[];
  files: string[];
  notes: string[];
  sessions: string[];
  checks: { passed: number; failed: number; notRun: number };
  comment: string;
  body: string;
}

const MAX_FILES = 200;
const q = (v: string): string => (/^[\w./@#()+-][^:"']*$/.test(v) ? v : JSON.stringify(v));

export function serializeReview(r: Omit<SavedReview, "slug" | "file">): string {
  const list = (key: string, values: string[]): string[] => (values.length ? [`${key}:`, ...values.map((v) => `  - ${q(v)}`)] : []);
  return [
    "---",
    "kind: review",
    `title: ${q(r.title)}`,
    `verdict: ${r.verdict}`,
    `by: ${q(r.by)}`,
    `created: ${r.created}`,
    `base: ${r.base}`,
    `head: ${r.head}`,
    `branch: ${q(r.branch)}`,
    `checks: ${r.checks.passed} passed, ${r.checks.failed} failed, ${r.checks.notRun} not run`,
    ...list("areas", r.areas),
    ...list("files", r.files),
    ...list("notes", r.notes),
    ...list("sessions", r.sessions),
    "---",
    "",
    r.comment.trim(),
    "",
    r.body.trim(),
    "",
  ].join("\n");
}

export function parseReview(text: string, file: string): SavedReview | null {
  const fm = parseFrontMatter(text);
  if (!fm || fm.fields.kind !== "review") return null;
  const f = fm.fields;
  const arr = (k: string): string[] => (Array.isArray(f[k]) ? (f[k] as string[]) : f[k] ? [String(f[k])] : []);
  const checks = /(\d+) passed, (\d+) failed, (\d+) not run/.exec(String(f.checks ?? ""));
  const verdict = (VERDICTS as readonly string[]).includes(String(f.verdict)) ? (String(f.verdict) as Verdict) : "comment";
  // The body is the reviewer's comment, then the packet; the packet always starts with "**Change**".
  const at = fm.body.indexOf("**Change**");
  return {
    slug: file.split("/").pop()!.replace(/\.md$/, ""),
    file,
    title: String(f.title ?? file),
    verdict,
    by: String(f.by ?? ""),
    created: String(f.created ?? ""),
    base: String(f.base ?? ""),
    head: String(f.head ?? ""),
    branch: String(f.branch ?? ""),
    areas: arr("areas"),
    files: arr("files"),
    notes: arr("notes"),
    sessions: arr("sessions"),
    checks: checks ? { passed: Number(checks[1]), failed: Number(checks[2]), notRun: Number(checks[3]) } : { passed: 0, failed: 0, notRun: 0 },
    comment: (at >= 0 ? fm.body.slice(0, at) : fm.body).trim(),
    body: at >= 0 ? fm.body.slice(at).trim() : "",
  };
}

export function readReviews(root: string): SavedReview[] {
  const dir = join(root, REVIEWS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => parseReview(readFileSync(join(dir, f), "utf8"), `${REVIEWS_DIR}/${f}`))
    .filter((r): r is SavedReview => !!r)
    .sort((a, b) => b.created.localeCompare(a.created) || b.slug.localeCompare(a.slug));
}

export function saveReview(root: string, packet: ReviewPacket, opts: { verdict: Verdict; comment?: string; by: string; head: string; now?: Date }): SavedReview {
  if (!VERDICTS.includes(opts.verdict)) throw new Error(`verdict must be one of ${VERDICTS.join(", ")}`);
  const now = opts.now ?? new Date();
  const day = now.toISOString().slice(0, 10);
  const code = packet.files.filter((f) => !f.path.startsWith(".sgx/"));
  const branch = packet.base.branch || "HEAD";
  const head = opts.head.slice(0, 7);
  const title = `${opts.verdict === "approved" ? "Approved" : opts.verdict === "changes" ? "Changes requested on" : "Comments on"} ${branch} at ${head}: ${code.length} file${code.length === 1 ? "" : "s"} in ${packet.areas.length} area${packet.areas.length === 1 ? "" : "s"}`;
  const record: Omit<SavedReview, "slug" | "file"> = {
    title,
    verdict: opts.verdict,
    by: opts.by,
    created: day,
    base: packet.base.ref === "HEAD" ? "HEAD" : packet.base.ref.slice(0, 12),
    head: opts.head.slice(0, 12),
    branch,
    areas: packet.areas.map((a) => a.key),
    files: code.map((f) => f.path).slice(0, MAX_FILES),
    notes: [...new Set([...packet.governing.map((g) => g.slug), ...packet.proposed.map((p) => p.slug)])],
    sessions: packet.sessions.map((s) => s.id),
    checks: {
      passed: packet.tests.filter((t) => t.status === "passed").length,
      failed: packet.tests.filter((t) => t.status === "failed").length,
      notRun: packet.tests.filter((t) => t.status === "not run").length,
    },
    comment: opts.comment ?? "",
    body: renderReview(packet, { markdown: true }),
  };
  const dir = join(root, REVIEWS_DIR);
  mkdirSync(dir, { recursive: true });
  allowInSgxGitignore(root, "reviews");
  const base = slugify(`${day} ${branch} ${head}`);
  let slug = base;
  for (let i = 2; existsSync(join(dir, `${slug}.md`)); i++) slug = `${base}-${i}`;
  writeFileSync(join(dir, `${slug}.md`), serializeReview(record));
  return { ...record, slug, file: `${REVIEWS_DIR}/${slug}.md` };
}
