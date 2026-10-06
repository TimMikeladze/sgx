import { expect, test } from 'bun:test'

import { parseUiInfo, sgxCommand } from '../src/lib/client.ts'

test('ui.json is trusted only for a loopback URL', () => {
  expect(parseUiInfo('{"url":"http://127.0.0.1:4817","pid":7,"root":"/r"}')).toEqual({ url: 'http://127.0.0.1:4817', pid: 7, root: '/r' })
  expect(parseUiInfo('{"url":"http://evil.example:80"}')).toBeUndefined()
  expect(parseUiInfo('not json')).toBeUndefined()
  expect(parseUiInfo(undefined)).toBeUndefined()
})

test('the sgx command comes from .mcp.json with mcp swapped out, else sgx on PATH', () => {
  expect(sgxCommand('{"mcpServers":{"sgx":{"command":"/usr/local/bin/bun","args":["/x/src/cli.ts","mcp"]}}}')).toEqual(['/usr/local/bin/bun', '/x/src/cli.ts'])
  expect(sgxCommand('{"mcpServers":{}}')).toEqual(['sgx'])
  expect(sgxCommand(undefined)).toEqual(['sgx'])
})
