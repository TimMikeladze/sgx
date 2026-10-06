import { describe, expect, test } from 'bun:test'

import {
  adoptBranch, agentDone, emptySession, endTurn, finishBranch, parseSession, relPath, reqMarker, setRequest, spawnAgent, startBranch, startTurn, toolFinished, toolStarted,
} from '../src/lib/session.ts'

describe('session', () => {
  test('a turn started from the page carries its request id until it ends', () => {
    let s = startTurn(emptySession(), { id: 't1', text: `From the codemap page ${reqMarker('r-abc1')}: explain auth`, at: 1 })
    expect(s).toMatchObject({ status: 'working', turn: { id: 't1', req: 'r-abc1', tools: 0 } })
    s = toolStarted(s, { tool: 'Read', input: {}, title: 'Reading a.ts', file: 'a.ts', at: 2 })
    expect(s.turn?.tools).toBe(1)
    expect(s.now).toEqual({ title: 'Reading a.ts', at: 2, file: 'a.ts' })
    s = endTurn(s, { answer: 'Done.', durationMs: 900, reason: 'answer', at: 3 })
    expect(s.status).toBe('idle')
    expect(s.turn).toBeUndefined()
    expect(s.last).toEqual({ prompt: expect.stringContaining('explain auth'), answer: 'Done.', durationMs: 900, endedAt: 3, reason: 'answer', req: 'r-abc1' })
  })

  test('TodoWrite replaces the plan; TaskCreate/TaskUpdate edit it', () => {
    let s = toolFinished(emptySession(), {
      tool: 'TodoWrite',
      isError: false,
      input: { todos: [{ content: 'Read', status: 'completed', activeForm: 'Reading' }, { content: 'Fix', status: 'in_progress', activeForm: 'Fixing' }] },
    })
    expect(s.plan).toEqual([
      { id: 't1', text: 'Read', status: 'completed', active: 'Reading' },
      { id: 't2', text: 'Fix', status: 'in_progress', active: 'Fixing' },
    ])
    s = toolFinished(emptySession(), { tool: 'TaskCreate', isError: false, input: { subject: 'Write test' }, result: { task: { id: '7', subject: 'Write test' } } })
    s = toolFinished(s, { tool: 'TaskUpdate', isError: false, input: { taskId: '7', status: 'in_progress' } })
    expect(s.plan).toEqual([{ id: '7', text: 'Write test', status: 'in_progress' }])
    expect(toolFinished(s, { tool: 'TaskUpdate', isError: false, input: { taskId: '7', status: 'deleted' } }).plan).toEqual([])
  })

  test('AskUserQuestion waits on the person until it returns', () => {
    let s = startTurn(emptySession(), { id: 't', text: 'go', at: 0 })
    s = toolStarted(s, { tool: 'AskUserQuestion', input: { questions: [{ question: 'Which DB?' }] }, at: 1 })
    expect(s).toMatchObject({ status: 'waiting', question: { text: 'Which DB?' } })
    s = toolFinished(s, { tool: 'AskUserQuestion', input: {}, isError: false })
    expect(s.status).toBe('working')
    expect(s.question).toBeUndefined()
  })

  test('touched files: an edit is not downgraded by a later read', () => {
    let s = toolFinished(emptySession(), { tool: 'Edit', input: {}, isError: false, file: 'a.ts' })
    s = toolFinished(s, { tool: 'Read', input: {}, isError: false, file: 'a.ts' })
    s = toolFinished(s, { tool: 'Read', input: {}, isError: false, file: 'b.ts' })
    expect(s.touched).toEqual({ 'a.ts': 'edit', 'b.ts': 'read' })
    expect(relPath('/repo', '/repo/src/x.ts')).toBe('src/x.ts')
    expect(relPath('/repo', '/elsewhere/x.ts')).toBe('/elsewhere/x.ts')
  })

  test('agents finish and the list keeps running ones', () => {
    let s = spawnAgent(emptySession(), { id: 'a1', label: 'Explore', type: 'Explore', at: 1 })
    s = agentDone(s, 'a1', 5)
    expect(s.agents[0]).toMatchObject({ id: 'a1', endedAt: 5 })
    for (let i = 0; i < 20; i++) s = spawnAgent(s, { id: `b${i}`, label: '', type: 'x', at: i })
    expect(s.agents.length).toBe(20) // all running; finished a1 dropped
    expect(parseSession('junk')).toEqual(emptySession())
  })
})

describe('branches and side requests', () => {
  test('a branch runs, finishes with its agent, and can be adopted', () => {
    let s = startBranch(emptySession(), { req: 'r-1', nodeId: 'n4', question: 'Redis?', agentId: 'a9', at: 1 })
    expect(s.requests['r-1']).toEqual({ status: 'running', at: 1, how: 'branch' })
    expect(finishBranch(s, 'other', 'x', true, 2)).toBe(s)
    s = finishBranch(s, 'a9', 'Use ioredis.', true, 5)
    expect(s.branches[0]).toMatchObject({ status: 'done', answer: 'Use ioredis.', endedAt: 5 })
    expect(s.requests['r-1']?.status).toBe('done')
    expect(adoptBranch(s, 'r-1').branches[0]?.adopted).toBe(true)
    expect(finishBranch(startBranch(emptySession(), { req: 'r-2', question: 'q', agentId: 'b', at: 1 }), 'b', '', false, 2).branches[0]?.status).toBe('failed')
  })

  test('request log keeps the newest 40', () => {
    let s = emptySession()
    for (let i = 0; i < 45; i++) s = setRequest(s, `r-${i}`, { status: 'done', at: i, how: 'side' })
    expect(Object.keys(s.requests)).toHaveLength(40)
    expect(s.requests['r-0']).toBeUndefined()
    expect(s.requests['r-44']).toBeDefined()
  })
})

test('edits during a turn are collected for the stale-note check', () => {
  let s = startTurn(emptySession(), { id: 't', text: 'go', at: 0 })
  s = toolFinished(s, { tool: 'Edit', input: {}, isError: false, file: 'a.ts' })
  s = toolFinished(s, { tool: 'Edit', input: {}, isError: false, file: 'a.ts' })
  s = toolFinished(s, { tool: 'Read', input: {}, isError: false, file: 'b.ts' })
  expect(s.turn?.edited).toEqual(['a.ts'])
})
