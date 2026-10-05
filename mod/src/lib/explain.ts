// Pure helpers for /explain: argument parsing, line slicing and prompt building.

export const MODES = {
  overview: 'Give a clear overview: purpose, main pieces, how data flows, anything surprising. Use short sections and bullet points.',
  eli5: 'Explain like I am new to programming. Use a concrete everyday analogy, avoid jargon, keep it under 200 words.',
  deep: 'Give an expert deep dive: control flow, invariants, edge cases, performance and failure modes. Quote short snippets where helpful.',
  lines: 'Walk through the code block by block (or line by line for short code). Use `L<n>` line references.',
  why: 'Explain the design rationale: why it is written this way, which alternatives exist, and the trade-offs.',
  flow: 'Trace the execution flow step by step as a numbered list, from entry point to result, naming functions as you go.',
  review: 'Explain what it does in two sentences, then list concrete risks or bugs, each with a one-line fix.',
} as const

export type Mode = keyof typeof MODES

export type Target =
  | { kind: 'file'; path: string; start?: number; end?: number }
  | { kind: 'diff' }
  | { kind: 'selection' }
  | { kind: 'text'; text: string }

export type ExplainArgs = { mode: Mode; target: Target }

const isMode = (s: string | undefined): s is Mode => !!s && s in MODES

/** `[mode] [path[:start[-end]] | diff | free text]`; empty target means the mouse selection. */
export function parseExplainArgs(raw: string): ExplainArgs {
  const words = raw.trim().split(/\s+/).filter(Boolean)
  const mode: Mode = isMode(words[0]?.toLowerCase()) ? (words.shift()!.toLowerCase() as Mode) : 'overview'
  const rest = words.join(' ')
  if (!rest) return { mode, target: { kind: 'selection' } }
  if (rest === 'diff') return { mode, target: { kind: 'diff' } }
  const m = /^([^\s:]+\.[A-Za-z0-9]+|[^\s:]*\/[^\s:]+)(?::(\d+)(?:-(\d+))?)?$/.exec(rest)
  if (m) {
    const start = m[2] ? Number(m[2]) : undefined
    const end = m[3] ? Number(m[3]) : start
    return { mode, target: { kind: 'file', path: m[1]!, ...(start ? { start, end } : {}) } }
  }
  return { mode, target: { kind: 'text', text: rest } }
}

/** Numbers lines (so the model can cite `L<n>`) and keeps only the requested range. */
export function sliceLines(source: string, start?: number, end?: number, maxChars = 60_000): string {
  const all = source.split('\n')
  const from = Math.max(1, start ?? 1)
  const to = Math.min(all.length, end ?? all.length)
  const out = all.slice(from - 1, to).map((line, i) => `${String(from + i).padStart(4)}  ${line}`).join('\n')
  return out.length > maxChars ? out.slice(0, maxChars) + '\n… (truncated)' : out
}

export function buildPrompt(mode: Mode, subject: string, body: string): string {
  return [
    `Explain the following ${subject}.`,
    MODES[mode],
    'Answer in GitHub-flavoured Markdown. No preamble.',
    '',
    '<code>',
    body,
    '</code>',
  ].join('\n')
}

export function describeTarget(t: Target): string {
  switch (t.kind) {
    case 'file':
      return t.start ? `${t.path}:${t.start}-${t.end}` : t.path
    case 'diff':
      return 'working-tree diff'
    case 'selection':
      return 'selection'
    case 'text':
      return t.text.length > 40 ? t.text.slice(0, 39) + '…' : t.text
  }
}
