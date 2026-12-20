/** Offline session drafts and note maintenance. Only explicit promotion crosses into shared notes. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { anchorCovers, anchorStates, formatAnchor, gist, parseNote, readNotes, serializeNote, writeNote, type Note, type NoteKind } from "./notes.ts";
import { repoPath } from "./paths.ts";
import type { Command, SessionView } from "./sessions.ts";
import { words } from "./text.ts";

const DIR = ".sgx/v2/learn";
const ID = /^draft-[a-f0-9]{16}\.md$/;

export interface Finding {
  kind: "conflict" | "duplicate" | "obsolete";
  notes: string[];
  reason: string;
}

export interface LearnResult {
  drafts: Note[];
  added: number;
  findings: Finding[];
  promoted?: Note;
  dismissed?: string;
  dryRun: boolean;
}

function directory(root: string): string {
  let path = root;
  for (const part of DIR.split("/")) {
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`refusing to follow a link to local drafts: ${path}`);
  }
  return path;
}

export function localDrafts(root: string): Note[] {
  const dir = directory(root);
  if (!existsSync(dir)) return [];
  const drafts: Note[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !ID.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (existsSync(`${path}.dismissed`)) continue;
    try {
      const note = parseNote(readFileSync(path, "utf8"), `${DIR}/${entry.name}`);
      if (note) drafts.push({ ...note, status: "proposed" });
    } catch (e) {
      // A reviewer can dismiss a draft while a hook is listing it.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return drafts.sort((a, b) => b.created.localeCompare(a.created) || a.slug.localeCompare(b.slug));
}

// Reject whole lines before sentence splitting. Never copy shell commands, outputs or transcript paths.
const PRIVATE = /[\x00-\x08\x0b-\x1f<>]|:\/\/|(?:^|[\s("'\x60])(?:~?\/|[a-z]:\\)|[\w.+-]+@[\w.-]+|\.env\b|\.(pem|p12|key)\b|(?:secret|password|passwd|bearer|authorization|credentials?|private[_ -]?key|api[_ -]?key|token|cookie)\b|(?:gh[pousr]_|github_pat_|sk[-_]|AKIA|xox[baprs]-)\w+|[a-zA-Z0-9+_-]{32,}|\b\d{8,}\b|\b[A-Z][A-Z0-9_]+\s*=|(?:postgres|database|redis)[_-]?url|-----BEGIN |(?:^|\s)\.\.[/\\]/i;
/** Keep ordinary prose only. Discard a whole line when it may contain private material. */
export function safeExcerpt(text: string): string {
  if (/-----BEGIN [^\n]*PRIVATE KEY/.test(text)) return "";
  let fenced = false;
  return text.split(/\r?\n/).filter((line) => {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      return false;
    }
    return !fenced && !PRIVATE.test(line) && !/ignore (?:all |the )?(?:previous|prior)|system prompt/i.test(line);
  }).join("\n").trim();
}

const RULE = /^(?:(?:rule|constraint|invariant)\s*:|never\b|always\b|do not\b|don't\b|avoid\b|only use\b)|\b(?:must(?:n't)?|cannot|is required to|has to remain)\b/i;
const DECISION = /^(?:decision|rationale|choice)\s*:|\b(?:decided|chose|selected|opted for|switched to|settled on|instead of|rather than)\b|\b(?:use|using|used|kept|keep|picked|prefer)\b.+\bbecause\b/i;
// "Fixed" or "resolved" on its own is a status report ("Mobile fixed."); a gotcha names the cause or the fix.
const GOTCHA = /^(?:fix|failure|cause|root cause|gotcha|workaround)\s*:|\b(?:broke|caused by|failed (?:because|when|if|with|due to)|did not work|fails? (?:if|when|because)|crashes? (?:if|when))\b|\b(?:fixed|resolved)\b.{0,80}?\b(?:by|because)\b/i;
/**
 * Progress narration, not knowledge: step counters ("Step 4 of 4 done"), first-person work in
 * progress ("I'm verifying…"), and sentences that lean on what came before ("That's fixed by the
 * ignore rules above.", "Both previously identified issues…").
 */
const STATUS = /\bstep \d+\s*(?:of|\/)\s*\d+|^\d+\s*\/\s*\d+\b|\b(?:I|we)(?:'|’)(?:m|re|ll|ve)\b|\bI am\b|\blet me\b|^(?:that|this|it|these|those|both|all|everything)(?:'|’|\b)|\b(?:above|below|previously identified|as (?:noted|mentioned) earlier)\b/i;
/**
 * An outage or an account limit is a moment, not something the code keeps true: "Root cause: the
 * production DB rejects every connection … exceeded the quota" was stale a day later.
 */
const INCIDENT = /\b(?:quota|outage|exceeded|spending limit|billing (?:issue|problem|failed)|unreachable|is down|went down|was down|rate[- ]limited|out of (?:credits|disk|space|memory)|rejects every (?:connection|request))\b/i;
/** A decision says why. Without a reason it is a changelog line ("it now follows a support conversation instead of a sales question"). */
const REASON = /\b(?:because|since|so that|so (?:it|we|the|a)|to (?:avoid|keep|prevent|stop|make|let)|otherwise|could|would|which (?:means|keeps|avoids|lets)|given)\b/i;
/** Quoted text is someone else's words, often an error message: "Cannot verify…" isn't a rule. */
const unquoted = (text: string) => text.replace(/`[^`]*`|"[^"]*"|“[^”]*”/g, " ");
const normalize = (text: string) => text.toLowerCase().replace(/^(decision|rule|constraint|gotcha|fix|failure):\s*/i, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

interface Claim {
  kind: NoteKind;
  title: string;
  evidence: string;
  paths: string[];
}

/**
 * Edited files whose path shares a word with the claim ("the transport must reject…" →
 * `server/sources/sql-transport.ts`), code before tests; null when none does. The edit nearest in
 * time was often a test or a config file written after the change.
 */
function topical(title: string, paths: string[]): string[] | null {
  const said = new Set(words(title).filter((w) => w.length >= 4));
  const score = (p: string) => p.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && [...said].some((s) => s.startsWith(w) || w.startsWith(s))).length;
  const test = (p: string) => /(^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[jt]sx?$/.test(p);
  const ranked = paths.map((p) => ({ p, n: score(p) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n || Number(test(a.p)) - Number(test(b.p)));
  return ranked.length ? ranked.slice(0, 3).map((x) => x.p) : null;
}

function claims(s: SessionView, paths: string[]): Claim[] {
  const out: Claim[] = [];
  const seen = new Set<NoteKind>();
  const indexed = new Set(paths);
  const edits = [...s.events.filter((e) => e.kind === "edit"), ...s.edited].filter((e) => e.path && indexed.has(e.path));
  const messages = s.events.filter((e) => e.kind === "prompt" || e.kind === "message");
  if (s.intent && !messages.some((e) => e.kind === "prompt")) messages.unshift({ text: s.intent, ts: s.started, kind: "prompt" });
  const final = messages.findLast((e) => e.kind === "message");
  if (s.outcome && final && s.outcome.startsWith(final.text)) {
    messages[messages.indexOf(final)] = { ...final, text: s.outcome };
  } else if (s.outcome) messages.push({ text: s.outcome, ts: s.ended, kind: "message" });
  for (const event of messages.reverse()) {
    for (const line of safeExcerpt(event.text).split("\n")) {
      const sentences = line.split(/(?<=[.!?])\s+/);
      for (const [index, sentence] of sentences.entries()) {
        let title = sentence.replace(/^\s*(?:[-*]|\d+\.)?\s*/, "").replaceAll("**", "").trim();
        const next = sentences[index + 1];
        if (next && /\bfailed\b|^failure:/i.test(title) && /^(?:(?:I|we) )?(?:fix(?:ed)?|resolved|workaround)\b/i.test(next) && title.length + next.length < 200) {
          title += ` ${next}`;
        }
        if (title.length < 12 || title.length > 200 || /[?:]$/.test(title) || STATUS.test(title)) continue;
        const plain = unquoted(title);
        if (INCIDENT.test(plain)) continue;
        const found = RULE.test(plain) ? "rule" : DECISION.test(plain) ? "decision" : GOTCHA.test(plain) ? "gotcha" : null;
        const kind = found === "decision" && !REASON.test(plain) ? null : found;
        if (!kind || seen.has(kind) || (event.kind === "prompt" && kind === "gotcha")) continue;
        const named = paths.filter((p) => title.includes(p) || title.includes(p.split("/").at(-1)!));
        const nearest = edits.reduce((a, b) => Math.abs(a.ts - event.ts) < Math.abs(b.ts - event.ts) ? a : b);
        const anchors = named.length ? named : paths.length <= 3 ? paths : topical(title, paths) ?? [nearest.path!];
        out.push({ title, kind, evidence: `${event.kind} at ${new Date(event.ts).toISOString()}`, paths: anchors.slice(0, 3) });
        seen.add(kind);
      }
    }
  }

  // Only a rerun of the same command after an edit establishes a recovery. No causal claim.
  const last = new Map<string, Command>();
  for (const c of s.commands) {
    if (c.unconfirmed || (c.kind !== "test" && c.kind !== "check") || c.cmd.length >= 300) continue;
    const previous = last.get(c.cmd);
    last.set(c.cmd, c);
    if (!c.ok || !previous || previous.ok) continue;
    const between = paths.filter((p) => edits.some((e) => e.path === p && e.ts > previous.ts && e.ts < c.ts));
    if (!between.length) continue;
    const evidence = `The same ${c.kind} command failed at ${new Date(previous.ts).toISOString()} and passed at ${new Date(c.ts).toISOString()} after edits to ${between.slice(0, 3).join(", ")}`;
    const gotcha = out.find((x) => x.kind === "gotcha" && x.paths.some((p) => between.includes(p)));
    if (gotcha) gotcha.evidence += `. ${evidence}`;
    else if (!seen.has("gotcha")) out.push({ kind: "gotcha", title: `${c.kind === "test" ? "Test" : "Check"} failed before edits to ${between[0]} and passed on rerun`, paths: between.slice(0, 3), evidence });
    break;
  }
  return out;
}

export function extract(graph: Graph, s: SessionView): Note[] {
  if (s.state !== "ended" || !s.edited.length || repoPath(graph.root, s.cwd) === null) return [];
  const known = graph.stmt<{ id: number }, [string]>("SELECT id FROM files WHERE path = ?");
  const paths = s.edited.map((e) => e.path).filter((p) =>
    !PRIVATE.test(p) && !/(^|\/)\.|[#*?{}[\]\\]/.test(p) && known.get(p) && repoPath(graph.root, p) === p);
  if (!paths.length) return [];
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s.id);
  const simple = /^[a-z0-9_-]{1,31}$/i.test(s.id) && !PRIVATE.test(s.id);
  const id = uuid || simple ? s.id : createHash("sha256").update(s.id).digest("hex").slice(0, 12);
  return claims(s, paths).map(({ kind, title, paths, evidence }) => {
    const key = JSON.stringify([normalize(title), paths.sort()]);
    const slug = "draft-" + createHash("sha256").update(key).digest("hex").slice(0, 16);
    return {
      kind, title, slug, file: `${DIR}/${slug}.md`, source: "note", status: "proposed",
      by: `${s.agent} session ${id}`, created: new Date(s.ended).toISOString().slice(0, 10),
      anchors: paths.map((path) => ({ path })), body: `Evidence from ${s.agent} session ${id}. ${evidence[0]!.toUpperCase()}${evidence.slice(1)}.`,
    };
  });
}

function overlap(a: Note, b: Note): boolean {
  if (!a.anchors.length && !b.anchors.length) return true;
  return a.anchors.some((x) => b.anchors.some((y) =>
    (!x.qualname || !y.qualname || x.qualname === y.qualname) &&
    (x.path === y.path || anchorCovers(x, y.path) || anchorCovers(y, x.path))));
}

const NEGATIVE = /\b(?:never|not|don't|avoid|forbid|forbidden|cannot|mustn't|disable|disallow)\b/i;
function instruction(text: string) {
  const terms = words(text.replace(/\b(?:always|must|should|never|not|don't|avoid|forbid|forbidden|cannot|mustn't|disable|disallow|allow|enable|rule|constraint)\b/gi, " "));
  return { negative: NEGATIVE.test(text), terms };
}

function maintenance(graph: Graph, notes: Note[]): Finding[] {
  const out: Finding[] = [];
  const prior = [];
  const known = graph.stmt<{ id: number }, [string]>("SELECT id FROM files WHERE path = ?");
  for (const n of notes) {
    // Drafts use exact file paths. Avoid a directory lookup across every indexed file per draft.
    const stale = n.file.startsWith(`${DIR}/`)
      ? n.anchors.filter((a) => !known.get(a.path)).map((anchor) => ({ anchor, state: "missing" }))
      : anchorStates(graph, n).filter((s) => s.state !== "current");
    if (stale.length) out.push({ kind: "obsolete", notes: [n.slug], reason: stale.map((s) => `${formatAnchor(s.anchor)} ${s.state}`).join(", ") });
    const title = normalize(n.title);
    const lines = [n.title, gist(n.body)].filter((l) => l && !l.startsWith("Evidence from ")).map(instruction);
    for (const p of prior) {
      const duplicate = p.title === title;
      const conflict = !duplicate && p.lines.some((a) => lines.some((b) => {
        if (a.negative === b.negative) return false;
        const shared = a.terms.filter((t) => b.terms.includes(t)).length;
        return shared > 0 && shared >= 0.7 * Math.max(a.terms.length, b.terms.length);
      }));
      if ((duplicate || conflict) && overlap(p.note, n)) {
        out.push({
          kind: duplicate ? "duplicate" : "conflict",
          notes: [p.note.slug, n.slug],
          reason: duplicate ? "matching titles and overlapping anchors" : "opposing wording on overlapping anchors",
        });
      }
    }
    prior.push({ note: n, title, lines });
  }
  return out;
}

function createLocalFile(path: string, content: string): boolean {
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

function ensurePrivate(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = join(dir, ".gitignore");
  createLocalFile(ignore, "*\n");
  if (!lstatSync(ignore).isFile() || readFileSync(ignore, "utf8").trim() !== "*") {
    throw new Error(`expected * in ${ignore} to keep drafts local`);
  }
}

/** The marker a promoted or dismissed draft leaves for its claim, whatever its anchors. */
const reviewedName = (title: string): string => `reviewed-${createHash("sha256").update(normalize(title)).digest("hex").slice(0, 16)}`;

type LearnOptions = { promote?: string; dismiss?: string; dryRun?: boolean };

export function learn(graph: Graph, sessions: SessionView[], options: LearnOptions = {}): LearnResult {
  const { root } = graph;
  const dir = directory(root);
  const shared = readNotes(root).filter((n) => n.status !== "retired");
  const drafts = localDrafts(root);
  const result: LearnResult = { drafts, added: 0, findings: [], dryRun: !!options.dryRun };
  const action = options.promote ?? options.dismiss;
  if (action !== undefined) {
    if (options.promote !== undefined && options.dismiss !== undefined) throw new Error("choose one of --promote or --dismiss");
    const draft = drafts.find((n) => n.slug === action);
    if (!draft) throw new Error(`no local draft ${action}`);
    if (!options.dryRun) {
      ensurePrivate(dir);
      const path = join(root, draft.file);
      const marker = `${path}.dismissed`;
      if (!createLocalFile(marker, "")) throw new Error(`draft already reviewed: ${action}`);
      // The same claim can come back under another id when its anchors are worked out differently.
      createLocalFile(join(dir, reviewedName(draft.title)), "");
      try {
        if (options.promote) {
          const { kind, title, body, by } = draft;
          result.promoted = writeNote(root, graph, { kind, title, body, by, anchors: draft.anchors.map(formatAnchor), status: "proposed" }).note;
          shared.push(result.promoted);
        } else result.dismissed = action;
      } catch (e) {
        unlinkSync(marker);
        throw e;
      }
      unlinkSync(path);
      drafts.splice(drafts.indexOf(draft), 1);
    }
  } else {
    const titles = new Map<string, Note[]>();
    const remember = (n: Note) => {
      const title = normalize(n.title);
      const group = titles.get(title) ?? [];
      group.push(n);
      titles.set(title, group);
    };
    [...shared, ...drafts].forEach(remember);
    for (const s of sessions) {
      for (const n of extract(graph, s)) {
        const path = join(root, n.file);
        if (titles.get(normalize(n.title))?.some((p) => overlap(p, n)) || existsSync(`${path}.dismissed`) || existsSync(join(dir, reviewedName(n.title)))) continue;
        if (!options.dryRun) {
          if (!result.added) ensurePrivate(dir);
          if (!createLocalFile(path, serializeNote(n))) continue;
        }
        drafts.push(n);
        remember(n);
        result.added++;
      }
    }
  }
  result.findings = maintenance(graph, [...shared, ...drafts]);
  return result;
}

export function renderLearn(r: LearnResult): string {
  const lines = [`${r.dryRun ? "Dry run. " : ""}${r.drafts.length} local draft${r.drafts.length === 1 ? "" : "s"} (${r.added} new).`];
  if (r.promoted) lines.push(`Proposed ${r.promoted.file}`);
  if (r.dismissed) lines.push(`Dismissed ${r.dismissed}`);
  for (const n of r.drafts) lines.push(`${n.slug} [${n.kind}] ${n.title}\n  ${n.anchors.map(formatAnchor).join(", ")}\n  ${n.body}`);
  for (const f of r.findings) lines.push(`Possible ${f.kind}: ${f.notes.join(", ")} (${f.reason})`);
  if (r.drafts.length) lines.push("sgx learn --promote <draft-id> or sgx learn --dismiss <draft-id>");
  return lines.join("\n");
}
