// The side channel: prompts for questions answered beside the main thread (a fork of the
// session, or a branch subagent) and parsers for their structured replies. Pure.
import { parseDiagramJson, type Diagram } from './diagram.ts'

export type SideKind = 'explain' | 'diagram' | 'map' | 'ideas' | 'risks' | 'ask' | 'prompt'

export type NodeDraft = { label: string; note?: string; files?: string[] }

const JSON_LIST =
  'Reply with ONLY a JSON array, no prose: [{"label": string (≤ 5 words), "note": string (one line), "files": string[] (repo-relative)}].'

/**
 * The prompt a fork of the session gets for a page request. `about` describes the node
 * (or the project). The fork must not use tools or change anything: it answers from what
 * the conversation already knows, reading nothing new.
 */
export function sidePrompt(kind: SideKind, about: string, question?: string): string {
  const head = `[Side question from the codemap page, answered beside the main work. Do not call tools and do not change anything; answer from what you already know of this codebase.]\nAbout: ${about}\n\n`
  switch (kind) {
    case 'explain':
      return `${head}Explain this part: what it does, how it fits, key files, gotchas. Markdown, under 400 words.`
    case 'ask':
    case 'prompt':
      return `${head}${question ?? ''}\n\nAnswer in Markdown, under 400 words.`
    case 'diagram':
      return `${head}Diagram its structure or main flow. Reply with ONLY a JSON object: {"title": string, "nodes": [{"id": string, "label": string}], "edges": [{"from": id, "to": id, "label"?: string}]}, 3-12 nodes, labels ≤ 3 words.`
    case 'map':
      return `${head}List its 2-6 main sub-parts for a mind map. ${JSON_LIST}`
    case 'ideas':
      return `${head}Suggest 2-4 concrete improvements or alternatives. ${JSON_LIST} The note says the benefit.`
    case 'risks':
      return `${head}List real risks: bugs, edge cases, security, performance, missing tests. 0-4 items, only ones you have grounds for. ${JSON_LIST}`
  }
}

/** First JSON array or object in `text`, parsed; undefined when there is none. */
function firstJson(text: string, open: '[' | '{'): unknown {
  const close = open === '[' ? ']' : '}'
  const start = text.indexOf(open)
  const end = text.lastIndexOf(close)
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/** Parses a JSON list of node drafts, dropping malformed entries. */
export function parseNodeList(text: string, max = 6): NodeDraft[] {
  const v = firstJson(text, '[')
  if (!Array.isArray(v)) return []
  return v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && typeof (x as Record<string, unknown>).label === 'string')
    .map(x => ({
      label: String(x.label).trim().slice(0, 60),
      ...(typeof x.note === 'string' && x.note.trim() ? { note: x.note.trim() } : {}),
      ...(Array.isArray(x.files) && x.files.length ? { files: x.files.filter(f => typeof f === 'string') as string[] } : {}),
    }))
    .filter(d => d.label)
    .slice(0, max)
}

export const parseSideDiagram = (text: string): Diagram | undefined => parseDiagramJson(text)

/** The branch subagent's task: investigate, never edit, report tradeoffs. */
export function branchPrompt(about: string, question: string): string {
  return [
    `Investigate this for the person working on the codebase, as an exploration branch beside the main work.`,
    `Context: ${about}`,
    `Question: ${question}`,
    'Read the relevant code. Do not edit, create or delete any file. Report in Markdown: what it would take (files, steps), the tradeoffs, the risks, and a one-line recommendation. Under 350 words.',
  ].join('\n')
}

/** The prompt main Claude gets when the person adopts a branch's findings. */
export function adoptPrompt(about: string, question: string, answer: string): string {
  return `I explored a branch from the codemap page and want to go with it.\nContext: ${about}\nBranch question: ${question}\nWhat the branch found:\n${answer.slice(0, 4000)}\n\nFold this into the current goal: update your plan, then carry on.`
}

/** The cheap call after a turn that proposes concepts the map is missing. */
export function conceptsPrompt(outline: string, answer: string): string {
  return [
    'A mind map tracks the structure of a codebase. Below is the map and the latest answer from the coding assistant.',
    'Propose 0-3 concepts, modules or data flows the answer shows that the map does not have yet. Skip anything already covered, trivial or speculative.',
    'Reply with ONLY a JSON array: [{"label": string (≤ 5 words), "parent": string (an existing node id like n3, or "root"), "note": string (one line)}]. [] when nothing is missing.',
    '',
    '<map>',
    outline.slice(0, 6000) || '(empty)',
    '</map>',
    '<answer>',
    answer.slice(0, 6000),
    '</answer>',
  ].join('\n')
}

export function parseConcepts(text: string): (NodeDraft & { parent: string })[] {
  const v = firstJson(text, '[')
  if (!Array.isArray(v)) return []
  return v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && typeof (x as Record<string, unknown>).label === 'string' && !!String((x as Record<string, unknown>).label).trim())
    .slice(0, 3)
    .map(x => ({
      label: String(x.label).trim().slice(0, 60),
      ...(typeof x.note === 'string' && x.note.trim() ? { note: x.note.trim() } : {}),
      parent: typeof x.parent === 'string' && x.parent.trim() ? x.parent.trim() : 'root',
    }))
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'when', 'from', 'that', 'this', 'is', 'it', 'as', 'by', 'without'])
const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w)).map(w => w.replace(/s$/, '').replace(/(ing|ion|ed)$/, '')))

/** True when two label+note texts share most of their meaningful words: a near-duplicate concept. */
export function similar(a: string, b: string): boolean {
  const x = words(a), y = words(b)
  if (!x.size || !y.size) return false
  const shared = [...x].filter(w => y.has(w)).length
  return shared / Math.min(x.size, y.size) >= 0.5
}

/** The prototype branch's task: build it for real, but only inside its own worktree. */
export function prototypePrompt(about: string, question: string, worktree: string): string {
  return [
    'Prototype this as an exploration branch beside the main work.',
    `Context: ${about}`,
    `Task: ${question}`,
    `Work ONLY inside the git worktree at ${worktree} (your working directory). Never touch files outside it, never commit, never push.`,
    'Make the smallest working change, run the relevant tests if there are any, then report in Markdown: what you changed (files), what works, what is left, and a one-line recommendation. Under 300 words.',
  ].join('\n')
}

/** Asks whether a topic's note still matches the code after its files changed. */
export function stalePrompt(label: string, note: string, diff: string): string {
  return [
    `A mind-map topic "${label}" has the note: "${note}".`,
    'Its files just changed:',
    '<diff>',
    diff.slice(0, 8000),
    '</diff>',
    'Is the note now wrong or missing something important? Reply with ONLY JSON: {"stale": boolean, "note": string (the corrected one-line note, ≤ 100 characters; repeat the old note when not stale)}.',
  ].join('\n')
}

export function parseStale(text: string): { stale: boolean; note: string } | undefined {
  const v = firstJson(text, '{') as { stale?: unknown; note?: unknown } | undefined
  if (!v || typeof v.stale !== 'boolean' || typeof v.note !== 'string' || !v.note.trim()) return undefined
  return { stale: v.stale, note: v.note.trim().slice(0, 140) }
}

/** `git diff --numstat` output to per-file counts (binary files count 0). */
export function parseNumstat(text: string): { path: string; added: number; removed: number }[] {
  return text
    .split('\n')
    .map(l => l.split('\t'))
    .filter(p => p.length === 3 && p[2])
    .map(([a, r, path]) => ({ path: path!, added: Number(a) || 0, removed: Number(r) || 0 }))
}
