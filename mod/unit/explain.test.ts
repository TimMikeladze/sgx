import { describe, expect, test } from 'bun:test'

import { parseExplainArgs, sliceLines } from '../src/lib/explain.ts'

describe('explain args', () => {
  test('mode + file range', () => {
    expect(parseExplainArgs('eli5 src/a.ts:10-20')).toEqual({ mode: 'eli5', target: { kind: 'file', path: 'src/a.ts', start: 10, end: 20 } })
  })
  test('defaults: overview + selection', () => {
    expect(parseExplainArgs('')).toEqual({ mode: 'overview', target: { kind: 'selection' } })
  })
  test('diff and free text', () => {
    expect(parseExplainArgs('review diff').target).toEqual({ kind: 'diff' })
    expect(parseExplainArgs('how does auth work').target).toEqual({ kind: 'text', text: 'how does auth work' })
  })
  test('single line and bare filename', () => {
    expect(parseExplainArgs('README.md:5').target).toEqual({ kind: 'file', path: 'README.md', start: 5, end: 5 })
  })
})

test('sliceLines numbers the requested range', () => {
  expect(sliceLines('a\nb\nc\nd', 2, 3)).toBe('   2  b\n   3  c')
})
