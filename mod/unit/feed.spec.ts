import { expect, test } from 'bun:test'

import { FEED_LIMIT, appendEvent, describeToolCall, parseFeed } from '../src/lib/feed.ts'

test('appendEvent caps the feed and assigns ids', () => {
  let feed = parseFeed(undefined)
  for (let i = 0; i < FEED_LIMIT + 5; i++) feed = appendEvent(feed, { at: i, kind: 'map', title: `e${i}` })
  expect(feed).toHaveLength(FEED_LIMIT)
  expect(feed[0]!.title).toBe('e5')
  expect(new Set(feed.map(e => e.id)).size).toBe(FEED_LIMIT)
})

test('parseFeed tolerates junk', () => {
  expect(parseFeed('nope')).toEqual([])
  expect(parseFeed('{}')).toEqual([])
})

test('describeToolCall keeps reads/edits/searches and skips the rest', () => {
  expect(describeToolCall('Read', { file_path: 'src/a.ts' })).toEqual({ title: 'Reading src/a.ts', file: 'src/a.ts' })
  expect(describeToolCall('Grep', { pattern: 'auth' })?.title).toBe('Searching for "auth"')
  expect(describeToolCall('TodoWrite', {})).toBeUndefined()
})
