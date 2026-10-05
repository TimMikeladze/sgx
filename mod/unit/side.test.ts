import { expect, test } from 'bun:test'

import { similar, stalePrompt, parseStale, parseNumstat, prototypePrompt, adoptPrompt, branchPrompt, conceptsPrompt, parseConcepts, parseNodeList, parseSideDiagram, sidePrompt } from '../src/lib/side.ts'

test('side prompts forbid tools and ask structured kinds for JSON', () => {
  expect(sidePrompt('explain', '"Auth" (node n1)')).toContain('Do not call tools')
  expect(sidePrompt('ideas', 'x')).toContain('ONLY a JSON array')
  expect(sidePrompt('diagram', 'x')).toContain('"nodes"')
  expect(sidePrompt('ask', 'x', 'why JWT?')).toContain('why JWT?')
})

test('parseNodeList reads the first JSON array and drops junk', () => {
  const reply = 'Sure:\n[{"label":"Cache","note":"faster","files":["a.ts", 3]},{"note":"no label"},{"label":"  "}]\nDone.'
  expect(parseNodeList(reply)).toEqual([{ label: 'Cache', note: 'faster', files: ['a.ts'] }])
  expect(parseNodeList('no json')).toEqual([])
  expect(parseNodeList('[1,2')).toEqual([])
})

test('parseSideDiagram and parseConcepts', () => {
  expect(parseSideDiagram('{"nodes":[{"id":"a"}],"edges":[]}')?.nodes).toHaveLength(1)
  expect(parseConcepts('[{"label":"Queue","parent":"n2","note":"jobs"},{"label":"Cron"},{"x":1},{"label":"A"},{"label":"B"}]')).toEqual([
    { label: 'Queue', note: 'jobs', parent: 'n2' },
    { label: 'Cron', parent: 'root' },
    { label: 'A', parent: 'root' },
  ])
})

test('branch work is read-only and adopting carries the findings', () => {
  expect(branchPrompt('"Store"', 'Redis?')).toContain('Do not edit, create or delete any file')
  expect(adoptPrompt('"Store"', 'Redis?', 'Use ioredis.')).toContain('Use ioredis.')
  expect(conceptsPrompt('- Auth [n1]', 'answer text')).toContain('- Auth [n1]')
})

test('similar catches near-duplicate concepts', () => {
  expect(similar('Turn completion Tracking when a turn finishes to update session.json status', 'Turn status tracking Signal when a turn completes to update session.json and UI status bar')).toBe(true)
  expect(similar('Session isolation Side questions spawn separate sessions', 'Side questions & subagents Parallel sessions spawned from map topics')).toBe(true)
  expect(similar('Bun server SSE edits', 'Typed nodes decision idea risk')).toBe(false)
})

test('stale-note verdicts and numstat parse defensively', () => {
  expect(stalePrompt('Auth', 'JWT, 1h', '+ttl = 2h')).toContain('+ttl = 2h')
  expect(parseStale('{"stale": true, "note": "JWT, 2h expiry"}')).toEqual({ stale: true, note: 'JWT, 2h expiry' })
  expect(parseStale('{"stale": "yes"}')).toBeUndefined()
  expect(parseNumstat('3\t1\tsrc/a.ts\n-\t-\timg.png\n\n')).toEqual([
    { path: 'src/a.ts', added: 3, removed: 1 },
    { path: 'img.png', added: 0, removed: 0 },
  ])
  expect(prototypePrompt('x', 'add cache', '/wt/r-1')).toContain('ONLY inside the git worktree at /wt/r-1')
})
