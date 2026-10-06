import { describe, expect, test } from 'bun:test'

import { layers, normalize, parseDiagramJson, toAscii, toMermaid } from '../src/lib/diagram.ts'

describe('diagram', () => {
  test('normalize adds missing nodes and drops junk edges', () => {
    const d = normalize({ nodes: [{ id: 'a' }], edges: [{ from: 'a', to: 'b' }, { from: '', to: 'a' }] })
    expect(d.nodes.map(n => n.id)).toEqual(['a', 'b'])
    expect(d.edges).toHaveLength(1)
  })

  test('layers use longest path and survive cycles', () => {
    const d = normalize({ nodes: [], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'a', to: 'c' }, { from: 'c', to: 'a' }] })
    expect(Object.fromEntries(layers(d))).toEqual({ a: 0, b: 1, c: 2 })
  })

  test('draws boxes and arrows top-down', () => {
    const ascii = toAscii({
      nodes: [{ id: 'cli', label: 'CLI' }, { id: 'api', label: 'API' }, { id: 'db', label: 'DB' }],
      edges: [{ from: 'cli', to: 'api' }, { from: 'cli', to: 'db' }],
    })
    expect(ascii).toMatchSnapshot()
    expect(ascii).toContain('│ CLI │')
    expect(ascii.match(/▼/g)).toHaveLength(2)
  })

  test('routes long edges as lines and lists back edges under the drawing', () => {
    const ascii = toAscii({ nodes: [], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'a', to: 'c' }, { from: 'c', to: 'a', label: 'retry' }] })
    expect(ascii).toMatchSnapshot()
    expect(ascii.match(/▼/g)).toHaveLength(2) // a→c and b→c share c's arrowhead
    expect(ascii).not.toContain('a ──▶ c')
    expect(ascii).toContain('c ↺ a (retry)')
  })

  test('mermaid sanitizes ids', () => {
    expect(toMermaid({ nodes: [{ id: 'a-b', label: 'say "hi"' }], edges: [{ from: 'a-b', to: 'c', label: 'x' }] })).toBe(
      'flowchart TD\n  a_b["say \'hi\'"]\n  c["c"]\n  a_b -->|x| c',
    )
  })

  test('parses JSON wrapped in prose or fences', () => {
    const d = parseDiagramJson('Here:\n```json\n{"nodes":[{"id":"x"}],"edges":[]}\n```')
    expect(d?.nodes[0]?.id).toBe('x')
    expect(parseDiagramJson('no json')).toBeUndefined()
  })
})
