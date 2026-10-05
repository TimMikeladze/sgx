// The map as the sgx server returns it (`GET /api/map` → `tree`), and the lookups the mod needs.
// Pure: mirrors sgx's src/map/map.ts MapNode, trimmed to the fields the mod reads.

export type NodeKind = 'topic' | 'decision' | 'idea' | 'risk' | 'task'

export type TreeNode = {
  id: string
  label: string
  kind: NodeKind
  status: string
  note: string
  options: { label: string; note?: string }[]
  chosen: string
  flags: string[]
  proposedNote?: string
  anchors: { kind: 'symbol' | 'file' | 'concept' | 'document'; target: string }[]
  children: TreeNode[]
}

export type MapView = {
  title: string
  tree: TreeNode
  stale: { node: string; label: string; target: string; state: 'changed' | 'dangling' }[]
}

export const flatten = (n: TreeNode): TreeNode[] => [n, ...n.children.flatMap(flatten)]

const norm = (s: string) => s.trim().toLowerCase()

/** By id, or a unique case-insensitive label. */
export function findNode(root: TreeNode, ref: string): TreeNode | undefined {
  const all = flatten(root)
  const byId = all.find(n => n.id === ref.trim())
  if (byId) return byId
  const byLabel = all.filter(n => n.id !== 'root' && norm(n.label) === norm(ref))
  return byLabel.length === 1 ? byLabel[0] : undefined
}

/** `"Auth" (node n3: note; files: a.ts, b.ts)`, for prompts. */
export function describeNode(root: TreeNode, id: string): string | undefined {
  const node = findNode(root, id)
  if (!node) return undefined
  const files = node.anchors.filter(a => a.kind === 'file' || a.kind === 'document').map(a => a.target)
  const symbols = node.anchors.filter(a => a.kind === 'symbol').map(a => a.target)
  const where = [files.length ? `files: ${files.join(', ')}` : '', symbols.length ? `symbols: ${symbols.join(', ')}` : ''].filter(Boolean).join('; ')
  return `"${node.label}" (node ${node.id}${node.note ? `: ${node.note}` : ''}${where ? `; ${where}` : ''})`
}

/** Indented outline with ids, for side prompts. */
export function toOutline(root: TreeNode): string {
  const lines: string[] = []
  const walk = (n: TreeNode, depth: number) => {
    for (const c of n.children) {
      const tag = c.kind === 'topic' ? '' : `[${c.kind}${c.status ? `·${c.status}` : ''}] `
      lines.push(`${'  '.repeat(depth)}- ${tag}${c.label} [${c.id}]${c.note ? `: ${c.note}` : ''}`)
      walk(c, depth + 1)
    }
  }
  walk(root, 0)
  return lines.join('\n')
}
