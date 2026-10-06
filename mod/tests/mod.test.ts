import type { CommandRunInput, On, TurnCompleteInput } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

import { requestPrompt } from '../src/features/live.ts'
import type { MapView, TreeNode } from '../src/lib/tree.ts'

const CWD = '/work/shop'
const URL = 'http://127.0.0.1:4817'

/** `/command args` as the person would type it in a fullscreen terminal. */
const typed = (command: string, args = ''): CommandRunInput => ({
  command,
  args,
  origin: { kind: 'composer' } as CommandRunInput['origin'],
  presentation: { isFullscreen: true, columns: 160 },
})

const node = (id: string, label: string, extra: Partial<TreeNode> = {}): TreeNode => ({
  id, label, kind: 'topic', status: '', note: '', options: [], chosen: '', flags: [], anchors: [], children: [], ...extra,
})

const mapOf = (...children: TreeNode[]): MapView => ({ title: 'shop', tree: node('root', 'shop', { children }), stale: [] })

/**
 * A fake `sgx ui`: `curl` calls against it are answered from `server`, and every POST is recorded.
 * Without `ui.json` in the files the mod finds no server, as when the page was never opened.
 */
function world(on: On, opts: { server?: boolean; map?: MapView; requests?: Record<string, unknown>[]; reply?: string; node?: { changes: { diff: string } } } = {}) {
  mock.store(on)
  const clock = mock.clock(on)
  const files: Record<string, string> = opts.server === false ? {} : { [`${CWD}/.sgx/ui.json`]: JSON.stringify({ url: URL, pid: 1, root: CWD }) }
  const server = { map: opts.map ?? mapOf(), requests: opts.requests ?? [], posts: [] as { path: string; body: Record<string, unknown> }[] }
  const asked: string[] = []
  on('session.cwd', async () => ({ value: CWD }))
  on('session.root', async () => ({ value: CWD }))
  on('ui.open', async () => ({ value: { isPlaced: true as const } }))
  on('fs.read', async (_$, e) => (String(e.path) in files ? { value: files[String(e.path)]! } : { deny: `ENOENT ${String(e.path)}` }))
  on('fs.write', async (_$, e) => {
    files[String(e.path)] = String(e.text)
    return { value: undefined }
  })
  on('fs.stat', async (_$, e) => (String(e.path) in files ? { value: { kind: 'file', size: 1, mtimeMs: 0 } as never } : { deny: 'ENOENT' }))
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('command.register', async () => ({ value: undefined }) as never)
  on('tool.register', async () => ({ value: undefined }) as never)
  on('turn.complete', async (_$, e) => ({ text: e.answer }))
  on('tool.call', { tool: 'TodoWrite' }, async () => ({ result: { oldTodos: [], newTodos: [] } as never }))
  on('tool.call', { tool: 'Read' }, async () => ({ result: { type: 'text' } as never }))
  on('tool.call', { tool: 'Edit' }, async () => ({ result: { filePath: '' } as never }))
  const exec = { calls: [] as string[][], answer: (_argv: string[]) => ({ exitCode: 0, stdout: '', stderr: '' }) }
  on('process.run', async (_$, e) => {
    const argv = (e as unknown as { argv: string[] }).argv
    exec.calls.push(argv)
    if (argv[0] === 'curl') {
      const target = argv.at(-1)!
      const path = target.slice(`${URL}/api/`.length)
      const at = argv.indexOf('--data-binary')
      const body = at >= 0 ? (JSON.parse(argv[at + 1]!) as Record<string, unknown>) : undefined
      if (body) server.posts.push({ path, body })
      const out =
        path === 'repos' ? { repos: [] }
        : path === 'map' ? server.map
        : path === 'agent/claim' ? { requests: server.requests.splice(0) }
        : path.startsWith('map/node/') ? (opts.node ?? { changes: { diff: '' } })
        : { ok: true }
      return { value: { exitCode: 0, stdout: JSON.stringify(out), stderr: '' } as never }
    }
    return { value: exec.answer(argv) as never }
  })
  on('model.complete', async (_$, e) => {
    asked.push(e.prompt)
    return { value: { isAnswered: true as const, text: opts.reply ?? 'An explanation.', usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }
  })
  const posted = (path: string) => server.posts.filter(p => p.path === path).map(p => p.body)
  const session = () => posted('agent/session').at(-1)?.session as Record<string, any>
  return { files, clock, exec, server, asked, posted, session }
}

/** Starts the session (so the request poller runs) and lets one poll drain the queued requests. */
async function poll($: { session: { start: (e: never) => Promise<unknown> } }, w: ReturnType<typeof world>) {
  await $.session.start({ source: 'startup', cwd: CWD, surface: null, isInteractive: true } as never)
  await w.clock.advance(1600)
  for (let i = 0; i < 8; i++) await w.clock.advance(0)
}

describe('session tracking for the page', () => {
  test('a turn from the page: working with its request id, plan from TodoWrite, then idle with a snapshot', async ($, on) => {
    const w = world(on)
    await $.turn.start({ turnId: 't1', text: 'From the codemap page [codemap r-x1]: explain auth' })
    expect(w.session()).toMatchObject({ status: 'working', turn: { id: 't1', req: 'r-x1' } })
    await $.tool.call({ tool: 'TodoWrite', todos: [{ content: 'Read auth', status: 'in_progress', activeForm: 'Reading auth' }] } as never)
    expect(w.session().plan).toEqual([{ id: 't1', text: 'Read auth', status: 'in_progress', active: 'Reading auth' }])
    await $.tool.call({ tool: 'Read', file_path: `${CWD}/src/auth.ts` } as never)
    expect(w.posted('agent/feed').map(f => f.title)).toContain('Reading src/auth.ts')
    await $.turn.complete({ turnId: 't1', answer: 'Auth uses JWTs.', durationMs: 1200, isAborted: false, reason: 'answer' } as TurnCompleteInput)
    expect(w.session()).toMatchObject({ status: 'idle', last: { req: 'r-x1', answer: 'Auth uses JWTs.' } })
    expect(w.posted('agent/snapshot')).toEqual([{ prompt: 'From the codemap page [codemap r-x1]: explain auth' }])
  })

  test('without a running sgx ui nothing is sent', async ($, on) => {
    const w = world(on, { server: false })
    await $.turn.start({ turnId: 't1', text: 'hi' })
    expect(w.server.posts).toEqual([])
    expect(w.exec.calls.filter(c => c[0] === 'curl')).toEqual([])
  })
})

describe('page requests', () => {
  test('main-loop prompts carry the request marker and the node context', () => {
    const map = mapOf(node('n1', 'Auth', { note: 'JWT login', anchors: [{ kind: 'symbol', target: '@k3f9a' }], children: [node('n2', 'Store', { kind: 'decision' })] }))
    expect(requestPrompt(map, { kind: 'decide', req: 'r-1', nodeId: 'n2', choice: 'Redis' })).toContain('[codemap r-1]: for the decision "Store" (node n2) I chose "Redis"')
    expect(requestPrompt(map, { kind: 'ideas', nodeId: 'n1' })).toContain('mcp__sgx__mindmap node with kind "idea" under node "n1"')
    expect(requestPrompt(map, { kind: 'prompt', question: 'add tests', nodeIds: ['n1'] })).toBe('From the codemap page: add tests\n\n(Map context: "Auth" (node n1: JWT login; symbols: @k3f9a).)')
    expect(requestPrompt(map, { kind: 'prompt', question: '  ' })).toBeUndefined()
  })

  test('a claimed prompt request becomes a main turn', async ($, on) => {
    const w = world(on, { requests: [{ kind: 'prompt', question: 'add tests', req: 'r-m1' }] })
    const submitted: string[] = []
    on('prompt.submit', async (_$, e) => {
      submitted.push(e.text)
      return { text: e.text }
    })
    await poll($ as never, w)
    await w.clock.advance(100)
    expect(submitted).toEqual(['From the codemap page [codemap r-m1]: add tests'])
  })
})

describe('side channel and branches', () => {
  test('a side question is answered by a fork, filed on the node, and never becomes a main turn', async ($, on) => {
    const w = world(on, { map: mapOf(node('n1', 'Auth')), requests: [{ kind: 'risks', mode: 'side', nodeId: 'n1', req: 'r-s1' }] })
    const forked: string[] = []
    const submitted: string[] = []
    on('model.fork', async (_$, e) => {
      forked.push(e.prompt)
      return { value: { isAnswered: true as const, text: '[{"label":"Token reuse","note":"refresh tokens never rotate","files":["src/auth.ts"]}]', usage: {} as never } }
    })
    on('prompt.submit', async (_$, e) => {
      submitted.push(e.text)
      return { text: e.text }
    })
    await poll($ as never, w)
    expect(forked[0]).toContain('Do not call tools')
    expect(w.posted('agent/node')).toContainEqual({ add: 'Token reuse', parent: 'n1', note: 'refresh tokens never rotate', files: ['src/auth.ts'], kind: 'risk' })
    expect(w.session().requests['r-s1']).toMatchObject({ status: 'done', how: 'side' })
    expect(submitted).toEqual([])
  })

  test('with nothing to fork yet, the side question falls back to main Claude', async ($, on) => {
    const w = world(on, { requests: [{ kind: 'explain', mode: 'side', req: 'r-s2' }] })
    const submitted: string[] = []
    on('model.fork', async () => ({ value: { isAnswered: false as const, reason: 'nothing-to-fork' as const } as never }))
    on('prompt.submit', async (_$, e) => {
      submitted.push(e.text)
      return { text: e.text }
    })
    await poll($ as never, w)
    await w.clock.advance(100)
    expect(submitted[0]).toContain('[codemap r-s2]')
    expect(w.session().requests['r-s2']).toMatchObject({ status: 'running', how: 'main' })
  })

  test('a branch starts a read-only Explore subagent in the background', async ($, on) => {
    const w = world(on, { requests: [{ kind: 'branch', question: 'Could Redis hold sessions?', req: 'r-b1' }] })
    const spawned: Record<string, unknown>[] = []
    on('agent.spawn', async (_$, e) => {
      spawned.push(e as never)
      return { model: 'haiku', agentId: 'ag1' }
    })
    await poll($ as never, w)
    expect(spawned[0]).toMatchObject({ subagent_type: 'Explore', run_in_background: true })
    expect(String(spawned[0]!.prompt)).toContain('Do not edit')
  })

  test('a prototype branch gets its own worktree under .sgx and a general-purpose agent', async ($, on) => {
    const w = world(on, { requests: [{ kind: 'branch', prototype: true, question: 'Add a cache', req: 'r-p1' }] })
    const spawned: Record<string, unknown>[] = []
    on('agent.spawn', async (_$, e) => {
      spawned.push(e as never)
      return { model: 'haiku', agentId: 'ag1' }
    })
    await poll($ as never, w)
    expect(w.exec.calls).toContainEqual(['git', '-C', CWD, 'worktree', 'add', '-b', 'sgx/r-p1', `${CWD}/.sgx/worktrees/r-p1`, 'HEAD'])
    expect(String(spawned[0]!.prompt)).toContain(`ONLY inside the git worktree at ${CWD}/.sgx/worktrees/r-p1`)
  })
})

describe('after a turn', () => {
  test('missing concepts land as suggested nodes; known ones are skipped', async ($, on) => {
    const w = world(on, { map: mapOf(node('n1', 'Auth')), reply: '[{"label":"Session cache","parent":"n1","note":"LRU in memory"},{"label":"Auth","parent":"root"}]' })
    await $.turn.start({ turnId: 't1', text: 'explain auth' })
    await $.turn.complete({ turnId: 't1', answer: 'Auth keeps sessions in an in-memory LRU cache. '.repeat(5), durationMs: 5, isAborted: false, reason: 'answer' } as TurnCompleteInput)
    for (let i = 0; i < 5; i++) await w.clock.advance(0)
    const adds = w.posted('agent/node').filter(b => b.add)
    expect(adds).toEqual([{ add: 'Session cache', parent: 'n1', note: 'LRU in memory', suggested: true }])
  })

  test('a node sgx marks changed gets a proposed note when the old one went stale', async ($, on) => {
    const map: MapView = { ...mapOf(node('n1', 'Auth', { note: 'JWT, 1h expiry' })), stale: [{ node: 'n1', label: 'Auth', target: '@k3f9a', state: 'changed' }] }
    const w = world(on, { map, reply: '{"stale": true, "note": "JWT, 2h expiry"}', node: { changes: { diff: '-ttl = 1h\n+ttl = 2h' } } })
    await $.turn.start({ turnId: 't1', text: 'longer sessions' })
    await $.tool.call({ tool: 'Edit', file_path: `${CWD}/src/auth.ts` } as never)
    await $.turn.complete({ turnId: 't1', answer: 'ok', durationMs: 5, isAborted: false, reason: 'answer' } as TurnCompleteInput)
    for (let i = 0; i < 5; i++) await w.clock.advance(0)
    expect(w.posted('agent/node')).toContainEqual({ node: 'n1', proposedNote: 'JWT, 2h expiry' })
    expect(w.asked.at(-1)).toContain('+ttl = 2h')
  })
})

describe('tools and commands', () => {
  test('explain attaches its write-up to the node through sgx', async ($, on) => {
    const w = world(on, { map: mapOf(node('n1', 'Auth')) })
    await $.tool.call({ tool: 'mcp__sgx__explain', title: 'Auth', markdown: '# Auth', node: 'Auth' } as never)
    expect(w.posted('agent/node')).toContainEqual({ node: 'n1', doc: '# Auth', focus: true })
    expect(w.posted('agent/feed').at(-1)).toMatchObject({ kind: 'explain', title: 'Auth', nodeId: 'n1' })
  })

  test('/mindmap opens the running server and needs lists what waits', async ($, on) => {
    const w = world(on, { map: mapOf(node('n1', 'Store', { kind: 'decision', status: 'open', options: [{ label: 'Redis' }, { label: 'Cookies' }] })) })
    expect((await $.command.run(typed('mindmap'))).text).toBe(`Live map: ${URL}/map`)
    expect(w.exec.calls).toContainEqual(['open', `${URL}/map`])
    expect((await $.command.run(typed('mindmap', 'needs'))).text).toBe('◆ Store [n1]\n    options: Redis | Cookies')
  })

  test('/mindmap with no server answers at once and leaves the browser to the start script', async ($, on) => {
    // A hook has 10 s and `sgx ui` can take longer to come up: the command must not wait for it.
    const w = world(on, { server: false })
    const reply = (await $.command.run(typed('mindmap'))).text
    expect(reply).toContain('Starting the map for this project')
    const start = w.exec.calls.find(c => c[0] === 'sh')!
    expect(start.slice(3, 7)).toEqual(['sh', CWD, `${CWD}/.sgx/ui.log`, '/map'])
    expect(start.slice(-5)).toEqual(['ui', '--port', '0', '--root', CWD])
    expect(w.exec.calls.filter(c => c[0] === 'open')).toEqual([])
  })
})
