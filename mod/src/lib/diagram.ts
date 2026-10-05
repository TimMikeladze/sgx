// Pure graph → ASCII (top-down boxes) and Mermaid. No `claude-code` runtime import.

export type DiagramNode = { id: string; label?: string }
export type DiagramEdge = { from: string; to: string; label?: string }
export type Diagram = { title?: string; nodes: DiagramNode[]; edges: DiagramEdge[] }

const MAX_LABEL = 28
const GAP = 3

type Placed = { id: string; label: string; layer: number; x: number; w: number; center: number; dummy: boolean }

const DUMMY = '\u0000'

/** Accepts loose input (missing nodes, duplicate ids, junk) and returns a clean diagram. */
export function normalize(input: Diagram): Diagram {
  const nodes = new Map<string, DiagramNode>()
  for (const n of input.nodes ?? []) {
    const id = String(n?.id ?? '').trim()
    if (id && !nodes.has(id)) nodes.set(id, { id, label: String(n.label ?? id).trim() || id })
  }
  const edges: DiagramEdge[] = []
  for (const e of input.edges ?? []) {
    const from = String(e?.from ?? '').trim()
    const to = String(e?.to ?? '').trim()
    if (!from || !to) continue
    for (const id of [from, to]) if (!nodes.has(id)) nodes.set(id, { id, label: id })
    edges.push({ from, to, ...(e.label ? { label: String(e.label) } : {}) })
  }
  return { ...(input.title ? { title: input.title } : {}), nodes: [...nodes.values()], edges }
}

/** Longest-path layering over the graph with back edges (cycles) ignored. */
export function layers(d: Diagram): Map<string, number> {
  const out = new Map<string, string[]>()
  for (const n of d.nodes) out.set(n.id, [])
  for (const e of d.edges) out.get(e.from)!.push(e.to)

  const state = new Map<string, 'visiting' | 'done'>()
  const order: string[] = []
  const back = new Set<string>()
  const visit = (id: string) => {
    state.set(id, 'visiting')
    for (const to of out.get(id)!) {
      if (state.get(to) === 'visiting') back.add(`${id}\u0000${to}`)
      else if (!state.has(to)) visit(to)
    }
    state.set(id, 'done')
    order.push(id)
  }
  for (const n of d.nodes) if (!state.has(n.id)) visit(n.id)

  const layer = new Map<string, number>(d.nodes.map(n => [n.id, 0]))
  for (const id of order.reverse()) {
    for (const to of out.get(id)!) {
      if (back.has(`${id}\u0000${to}`) || to === id) continue
      layer.set(to, Math.max(layer.get(to)!, layer.get(id)! + 1))
    }
  }
  return layer
}

const clip = (s: string) => (s.length > MAX_LABEL ? s.slice(0, MAX_LABEL - 1) + '…' : s)

function place(d: Diagram, layer: Map<string, number>): Placed[][] {
  const depth = Math.max(0, ...layer.values()) + 1
  const rows: Placed[][] = Array.from({ length: depth }, () => [])
  const index = new Map(d.nodes.map((n, i) => [n.id, i]))
  const parents = new Map<string, string[]>()
  for (const e of d.edges) parents.set(e.to, [...(parents.get(e.to) ?? []), e.from])

  for (let i = 0; i < depth; i++) {
    const ids = d.nodes.filter(n => layer.get(n.id) === i).map(n => n.id)
    const prev = new Map((rows[i - 1] ?? []).map((p, k) => [p.id, k]))
    const score = (id: string) => {
      const ps = (parents.get(id) ?? []).filter(p => prev.has(p)).map(p => prev.get(p)!)
      return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : Number.MAX_SAFE_INTEGER
    }
    ids.sort((a, b) => score(a) - score(b) || index.get(a)! - index.get(b)!)
    let x = 0
    rows[i] = ids.map(id => {
      const dummy = id.startsWith(DUMMY)
      const label = dummy ? '' : clip(d.nodes[index.get(id)!]!.label ?? id)
      const w = dummy ? 1 : label.length + 4
      const p = { id, label, layer: i, x, w, center: x + Math.floor(w / 2), dummy }
      x += w + (dummy ? 2 : GAP)
      return p
    })
  }
  const widths = rows.map(r => (r.length ? r.at(-1)!.x + r.at(-1)!.w : 0))
  const max = Math.max(0, ...widths)
  rows.forEach((r, i) => {
    const shift = Math.floor((max - widths[i]!) / 2)
    for (const p of r) {
      p.x += shift
      p.center += shift
    }
  })
  return rows
}

const U = 1, D = 2, L = 4, R = 8
const GLYPH: Record<number, string> = {
  [U]: '│', [D]: '│', [U | D]: '│', [L]: '─', [R]: '─', [L | R]: '─',
  [U | R]: '└', [U | L]: '┘', [D | R]: '┌', [D | L]: '┐',
  [U | D | R]: '├', [U | D | L]: '┤', [L | R | D]: '┬', [L | R | U]: '┴', [U | D | L | R]: '┼',
}

/** Renders a top-down layered ASCII diagram plus a list of edges it could not draw inline. */
export function toAscii(input: Diagram): string {
  const d = normalize(input)
  if (d.nodes.length === 0) return '(empty diagram)'
  const layer = layers(d)

  // Long forward edges become chains through 1-cell dummy nodes so they draw as lines.
  const nodes = [...d.nodes]
  const segments: DiagramEdge[] = []
  const notes: string[] = []
  const label = (id: string) => clip(d.nodes.find(n => n.id === id)?.label ?? id)
  let dummies = 0
  for (const e of d.edges) {
    const a = layer.get(e.from)!, b = layer.get(e.to)!
    if (b <= a) {
      notes.push(`${label(e.from)} ↺ ${label(e.to)}${e.label ? ` (${e.label})` : ''}`)
      continue
    }
    if (e.label) notes.push(`${label(e.from)} ──▶ ${label(e.to)}: ${e.label}`)
    let prev = e.from
    for (let l = a + 1; l < b; l++) {
      const id = `${DUMMY}${dummies++}`
      nodes.push({ id })
      layer.set(id, l)
      segments.push({ from: prev, to: id })
      prev = id
    }
    segments.push({ from: prev, to: e.to })
  }
  const rows = place({ nodes, edges: segments }, layer)
  const byId = new Map(rows.flat().map(p => [p.id, p]))
  const width = Math.max(...rows.flat().map(p => p.x + p.w))
  const drawn: DiagramEdge[][] = rows.map(() => [])
  for (const e of segments) drawn[byId.get(e.from)!.layer]!.push(e)

  // y offsets: box (3 rows) then a channel of one row per edge + arrow row
  const tops: number[] = []
  let y = 0
  rows.forEach((_, i) => {
    tops.push(y)
    y += 3 + (i < rows.length - 1 ? Math.max(1, drawn[i]!.length) + 1 : 0)
  })
  const height = y
  const bits: number[][] = Array.from({ length: height }, () => Array(width).fill(0))
  const chars: (string | undefined)[][] = Array.from({ length: height }, () => Array(width).fill(undefined))
  const add = (r: number, c: number, m: number) => { bits[r]![c]! |= m }

  rows.forEach((row, i) => {
    const edges = [...drawn[i]!].sort((p, q) => byId.get(p.from)!.center - byId.get(q.from)!.center)
    const start = tops[i]! + 3
    const arrowRow = start + Math.max(1, edges.length)
    edges.forEach((e, k) => {
      const sx = byId.get(e.from)!.center, tx = byId.get(e.to)!.center
      const r = start + k
      for (let yy = start; yy < r; yy++) add(yy, sx, U | D)
      if (sx === tx) add(r, sx, U | D)
      else {
        add(r, sx, U | (tx > sx ? R : L))
        add(r, tx, D | (tx > sx ? L : R))
        for (let xx = Math.min(sx, tx) + 1; xx < Math.max(sx, tx); xx++) add(r, xx, L | R)
      }
      for (let yy = r + 1; yy <= arrowRow; yy++) add(yy, tx, U | D)
      if (!byId.get(e.to)!.dummy) chars[arrowRow]![tx] = '▼'
    })
    for (const p of row) {
      const t = tops[i]!
      if (p.dummy) {
        for (let yy = t; yy < t + 3; yy++) add(yy, p.x, U | D)
        continue
      }
      const hasOut = edges.some(e => e.from === p.id)
      chars[t]![p.x] = '┌'
      chars[t]![p.x + p.w - 1] = '┐'
      chars[t + 2]![p.x] = '└'
      chars[t + 2]![p.x + p.w - 1] = '┘'
      for (let xx = p.x + 1; xx < p.x + p.w - 1; xx++) {
        chars[t]![xx] = '─'
        chars[t + 2]![xx] = xx === p.center && hasOut ? '┬' : '─'
      }
      chars[t + 1]![p.x] = '│'
      chars[t + 1]![p.x + p.w - 1] = '│'
      const text = ` ${p.label} `.padEnd(p.w - 2)
      for (let k = 0; k < text.length; k++) chars[t + 1]![p.x + 1 + k] = text[k]!
    }
  })

  const lines = bits.map((row, r) =>
    row.map((m, c) => chars[r]![c] ?? (m ? GLYPH[m] ?? '┼' : ' ')).join('').trimEnd(),
  )
  const out = [input.title ? `${input.title}\n` : '', lines.join('\n')]
  if (notes.length) out.push('\n\nNotes:\n' + notes.map(n => `  • ${n}`).join('\n'))
  return out.join('').replace(/^\n+/, '')
}

const mid = (id: string) => id.replace(/[^A-Za-z0-9_]/g, '_') || 'n'
const mlabel = (s: string) => s.replace(/"/g, "'")

export function toMermaid(input: Diagram): string {
  const d = normalize(input)
  const lines = ['flowchart TD']
  for (const n of d.nodes) lines.push(`  ${mid(n.id)}["${mlabel(n.label ?? n.id)}"]`)
  for (const e of d.edges) lines.push(`  ${mid(e.from)} -->${e.label ? `|${mlabel(e.label)}|` : ''} ${mid(e.to)}`)
  return lines.join('\n')
}

export function toMarkdown(input: Diagram): string {
  return ['```', toAscii(input), '```', '', 'Mermaid:', '', '```mermaid', toMermaid(input), '```'].join('\n')
}

/** Pulls the first JSON object out of a model reply (tolerates code fences and prose). */
export function parseDiagramJson(text: string): Diagram | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as Diagram
    const d = normalize(raw)
    return d.nodes.length ? d : undefined
  } catch {
    return undefined
  }
}
