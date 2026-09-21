/**
 * Handle-addressed edits (docs/token-budget.md P3): the cheapest edit an agent can write.
 *
 * A heredoc or an `Edit` call resends enough old text to be unique in the *file*; here `old` only has
 * to be unique within one symbol or Markdown section, so a few words do. `body` replaces the whole
 * symbol, doc comment included. Both are refused rather than misapplied: a symbol that changed on
 * disk since it was indexed, an `old` that is missing or ambiguous, a file outside the git worktree.
 * After writing, the file is re-indexed and checked the way the post-edit hook does, and the answer
 * carries a short diff, so the agent needs no read-back.
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { check, renderCheck } from "../analysis/check.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { gitOk } from "../git/git.ts";
import { lookupSymbol, type SymbolRow } from "../index/handles.ts";
import { indexRepo } from "../index/indexer.ts";
import { docStart, loadSymsById } from "../render/symbols.ts";
import type { Command } from "../cli.ts";
import { parseFlags } from "../index/cli.ts";
import { SessionLedger } from "./ledger.ts";

export interface EditRequest {
  /** A handle, `path#qualname` or unique name. */
  handle: string;
  /** Text to replace; it has to occur exactly once inside the symbol. */
  old?: string;
  new?: string;
  /** The symbol's whole new source, doc comment included. */
  body?: string;
}

export type EditResult = { ok: true; handle: string; path: string; text: string } | { ok: false; error: string };

/** Lines of context around a change in the diff the answer carries. */
const CONTEXT = 2;
/** A diff longer than this is cut: the agent wrote it, it only needs to see where it landed. */
const DIFF_MAX_LINES = 40;

/** `SGX_EDIT=0` (or `false`, `off`) turns the tool off, on every surface. */
export function editEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.SGX_EDIT ?? "").toLowerCase();
  return !(v === "0" || v === "false" || v === "off");
}

const fail = (error: string): EditResult => ({ ok: false, error });

function lookup(graph: Graph, ref: string): SymbolRow | string {
  const found = lookupSymbol(graph, ref);
  if ("none" in found) return `no symbol matches '${ref}'`;
  if ("candidates" in found) return `'${ref}' is ambiguous; use a handle:\n${found.candidates.map((c) => `  ${c.handle} ${c.path}:${c.start_line}`).join("\n")}`;
  return found.symbol;
}

/** Whether `abs` is inside the git worktree that holds `root` (symlinks resolved). */
async function inWorktree(root: string, abs: string): Promise<boolean> {
  let top: string;
  try {
    top = realpathSync((await gitOk(root, ["rev-parse", "--show-toplevel"])).trim());
  } catch {
    return false;
  }
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return false;
  }
  const rel = relative(top, real);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** A unified diff of one changed span: `before` and `after` are whole files as lines. */
export function spanDiff(path: string, before: string[], after: string[]): string {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const from = Math.max(0, head - CONTEXT);
  const oldEnd = Math.min(before.length, before.length - tail + CONTEXT);
  const newEnd = Math.min(after.length, after.length - tail + CONTEXT);
  const lines = [`--- a/${path}`, `+++ b/${path}`, `@@ -${from + 1},${oldEnd - from} +${from + 1},${newEnd - from} @@`];
  for (let i = from; i < head; i++) lines.push(` ${before[i]}`);
  for (let i = head; i < before.length - tail; i++) lines.push(`-${before[i]}`);
  for (let i = head; i < after.length - tail; i++) lines.push(`+${after[i]}`);
  for (let i = after.length - tail; i < newEnd; i++) lines.push(` ${after[i]}`);
  if (lines.length > DIFF_MAX_LINES + 3) {
    const cut = lines.length - DIFF_MAX_LINES - 3;
    return [...lines.slice(0, DIFF_MAX_LINES + 3), `… ${cut} more diff line${cut === 1 ? "" : "s"}`].join("\n");
  }
  return lines.join("\n");
}

const count = (hay: string, needle: string): number => {
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
};

/** Apply one edit. The graph is refreshed for the file first, and again after writing. */
export async function editSymbol(graph: Graph, req: EditRequest, opts: { ledger?: SessionLedger; env?: Record<string, string | undefined> } = {}): Promise<EditResult> {
  if (!editEnabled(opts.env)) return fail("edit is turned off here (SGX_EDIT=0); edit the file with your own tools");
  const hasBody = req.body !== undefined;
  const hasOld = req.old !== undefined || req.new !== undefined;
  if (hasBody === hasOld) return fail("edit takes either {old, new} or {body}");
  if (hasOld && (req.old === undefined || req.new === undefined)) return fail("edit needs both old and new");
  if (hasOld && req.old === "") return fail("old is empty: name the text to replace");

  const seen = lookup(graph, req.handle);
  if (typeof seen === "string") return fail(seen);
  const root = graph.root;
  const abs = join(root, seen.path);
  if (!(await inWorktree(root, abs))) return fail(`${seen.path} is outside the git worktree; sgx only edits files it tracks there`);

  // The index is refreshed for this file before anything is written: a symbol that changed on disk
  // since it was indexed is the stale view P3 refuses, not one to patch blind.
  await indexRepo(graph, { files: [seen.path], skipGit: true });
  const now = lookup(graph, seen.handle);
  if (typeof now === "string") return fail(`${seen.handle} is gone from ${seen.path}: the file changed since it was indexed. Find it again (outline ${seen.path}).`);
  if (now.body_hash !== seen.body_hash) return fail(`${seen.handle} changed on disk since it was indexed; show it again, then retry the edit`);

  const [sym] = loadSymsById(graph, [now.id]);
  if (!sym) return fail(`no symbol matches '${req.handle}'`);
  const text = readFileSync(abs, "utf8");
  const lines = text.split("\n");
  const from = docStart(sym, lines); // 1-based, doc comment included
  const to = sym.endLine;
  const span = lines.slice(from - 1, to).join("\n");

  let replaced: string;
  if (hasBody) {
    replaced = req.body!.replace(/\n$/, "");
  } else {
    const n = count(span, req.old!);
    if (n === 0) return fail(`old text not found in ${sym.handle} (${sym.path}:${from}-${to}); \`show ${sym.handle}\` has its exact source`);
    if (n > 1) return fail(`old text appears ${n} times in ${sym.handle} (${sym.path}:${from}-${to}); add a few words around it so it is unique`);
    replaced = span.replace(req.old!, () => req.new!);
  }
  if (replaced === span) return fail("nothing to change: the new text is the same as the old");

  const after = [...lines.slice(0, from - 1), ...replaced.split("\n"), ...lines.slice(to)];
  writeFileSync(abs, after.join("\n"));
  await indexRepo(graph, { files: [sym.path], skipGit: true });
  // The agent wrote this body, so it holds it: but the ledger's copy is the old one, and a later
  // `show` must send the new source rather than call it unchanged.
  opts.ledger?.forget([sym.handle]);

  const result = await check(graph, { mode: "diff", file: sym.path });
  const after2 = lookup(graph, sym.handle);
  const where = typeof after2 === "string" ? `${sym.path}` : `${sym.path}:${after2.start_line}-${after2.end_line}`;
  const out = [`edited ${sym.handle} ${sym.qualname || sym.name}  ${where}`, spanDiff(sym.path, lines, after)];
  out.push(result.findings.length ? renderCheck(result) : "check: clean");
  if (typeof after2 === "string") out.push(`note: ${sym.handle} no longer resolves (renamed?); \`outline ${sym.path}\` has the new handle`);
  return { ok: true, handle: sym.handle, path: sym.path, text: out.join("\n") };
}

/**
 * `sgx edit <handle> --old <text> --new <text>` or `--body <text>`: the same edit for agents that reach
 * sgx through the shell (fx, harness workers). A value of `-` reads it from stdin, so a heredoc can
 * carry a body with any quoting in it.
 */
export const editCommand: Command = {
  summary: "edit a symbol or Markdown section by handle: --old/--new (unique within it) or --body",
  owner: "P3",
  async run(ctx) {
    const flags = parseFlags(ctx.args, ["--old", "--new", "--body", "--session"]);
    const [handle] = flags.positional;
    if (!handle || flags.positional.length > 1) {
      console.error("usage: sgx edit <handle> --old <text> --new <text> | --body <text>  (a value of - reads stdin)");
      return 2;
    }
    const req: EditRequest = { handle };
    let stdin: string | undefined;
    for (const key of ["old", "new", "body"] as const) {
      let v = flags.values.get(`--${key}`);
      if (v === "-") v = stdin ??= await Bun.stdin.text();
      if (v !== undefined) req[key] = v;
    }
    const graph = openGraph(ctx.root);
    try {
      const empty = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files").get()!.n === 0;
      if (empty) await indexRepo(graph);
      const session = flags.values.get("--session");
      const opts = session ? { ledger: new SessionLedger(graph, session) } : {};
      let r = await editSymbol(graph, req, opts);
      // A symbol written since the last index (a new function, a renamed one) is not known yet:
      // refresh the whole graph once and try again.
      if (!r.ok && r.error.startsWith("no symbol matches") && !empty) {
        await indexRepo(graph);
        r = await editSymbol(graph, req, opts);
      }
      if (!r.ok) {
        console.error(`sgx edit: ${r.error}`);
        return 1;
      }
      ctx.out(ctx.json ? JSON.stringify(r) : r.text);
      return 0;
    } finally {
      graph.close();
    }
  },
};
