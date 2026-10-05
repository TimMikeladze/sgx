// What Claude is doing in this session, for the browser companion: turn status, the plan
// (TodoWrite / Task tools), subagents, the node Claude works in and the files it touched.
// Pure reducers: the mod reads session.json, applies one, writes it back.

export type PlanItem = { id: string; text: string; status: 'pending' | 'in_progress' | 'completed'; active?: string }

export type AgentRun = { id: string; label: string; type: string; startedAt: number; endedAt?: number }

/** An exploration branch: a read-only subagent investigating a question beside the main work. */
export type Branch = {
  req: string
  nodeId?: string
  question: string
  agentId?: string
  status: 'running' | 'done' | 'failed'
  startedAt: number
  endedAt?: number
  answer?: string
  adopted?: boolean
  discarded?: boolean
  /** Prototype branches: the git worktree the subagent edits, and its branch name. */
  worktree?: string
  gitBranch?: string
  diffStat?: { path: string; added: number; removed: number }[]
}

export type RequestState = { status: 'running' | 'done' | 'failed'; at: number; how: 'side' | 'branch' | 'main'; error?: string }

export type Session = {
  status: 'idle' | 'working' | 'waiting'
  /** The running turn. `req` is the browser request it answers, when it came from the page. */
  turn?: { id: string; prompt: string; startedAt: number; req?: string; tools: number; edited?: string[] }
  /** The last finished turn. */
  last?: { prompt: string; answer: string; durationMs: number; endedAt: number; reason: string; req?: string }
  /** The latest tool call, shown as the live ticker. */
  now?: { title: string; at: number; file?: string }
  plan: PlanItem[]
  agents: AgentRun[]
  /** The map node Claude works in: set by the tool's `focus` action or by reading a node's files. */
  focus?: { node: string; at: number; why: string }
  /** Repo-relative files Claude read or edited this session (edit wins). */
  touched: Record<string, 'read' | 'edit'>
  /** A question Claude is asking in the terminal (AskUserQuestion) and waits on. */
  question?: { text: string; at: number }
  branches: Branch[]
  /** Page requests answered off the main loop (side forks, branches), by request id. */
  requests: Record<string, RequestState>
}

export const emptySession = (): Session => ({ status: 'idle', plan: [], agents: [], touched: {}, branches: [], requests: {} })

export function parseSession(text: string | undefined): Session {
  if (!text) return emptySession()
  try {
    const v = JSON.parse(text) as Partial<Session>
    return { ...emptySession(), ...v, plan: v.plan ?? [], agents: v.agents ?? [], touched: v.touched ?? {}, branches: v.branches ?? [], requests: v.requests ?? {} }
  } catch {
    return emptySession()
  }
}

/** The marker the companion puts in prompts it submits, so the page can follow its own request. */
export const reqMarker = (req: string) => `[codemap ${req}]`
export const reqOf = (text: string) => /\[codemap (r-[\w-]+)\]/.exec(text)?.[1]

const MAX_PROMPT = 600
const MAX_ANSWER = 6000
const MAX_AGENTS = 12

export function startTurn(s: Session, t: { id: string; text: string; at: number }): Session {
  const req = reqOf(t.text)
  return {
    ...s,
    status: 'working',
    turn: { id: t.id, prompt: t.text.slice(0, MAX_PROMPT), startedAt: t.at, tools: 0, ...(req ? { req } : {}) },
  }
}

export function endTurn(s: Session, t: { answer: string; durationMs: number; reason: string; at: number }): Session {
  const { turn, question: _q, ...rest } = s
  return {
    ...rest,
    status: 'idle',
    last: {
      prompt: turn?.prompt ?? '',
      answer: t.answer.length > MAX_ANSWER ? t.answer.slice(0, MAX_ANSWER) + '\n\n…' : t.answer,
      durationMs: t.durationMs,
      endedAt: t.at,
      reason: t.reason,
      ...(turn?.req ? { req: turn.req } : {}),
    },
  }
}

/** Repo-relative form of `path` when it is inside `cwd`. */
export function relPath(cwd: string, path: string): string {
  const root = cwd.endsWith('/') ? cwd : cwd + '/'
  return path.startsWith(root) ? path.slice(root.length) : path
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const PLAN_STATUS = ['pending', 'in_progress', 'completed'] as const
const planStatus = (v: unknown): PlanItem['status'] => (PLAN_STATUS.includes(v as never) ? (v as PlanItem['status']) : 'pending')

/** Before a tool runs: the live ticker, the tool count and a question Claude is about to ask. */
export function toolStarted(s: Session, call: { tool: string; input: Record<string, unknown>; title?: string; file?: string; at: number }): Session {
  let next: Session = { ...s }
  if (next.turn) next.turn = { ...next.turn, tools: next.turn.tools + 1 }
  if (call.title) next.now = { title: call.title, at: call.at, ...(call.file ? { file: call.file } : {}) }
  if (call.tool === 'AskUserQuestion') {
    const qs = Array.isArray(call.input.questions) ? (call.input.questions as { question?: unknown }[]) : []
    const text = qs.map(q => str(q.question)).filter(Boolean).join(' · ')
    if (text) next = { ...next, status: 'waiting', question: { text, at: call.at } }
  }
  return next
}

/** After a tool ran: the plan, touched files, and the end of a question. */
export function toolFinished(s: Session, call: { tool: string; input: Record<string, unknown>; result?: unknown; isError: boolean; file?: string }): Session {
  let next: Session = s
  if (call.tool === 'AskUserQuestion' && s.question) {
    const { question: _q, ...rest } = s
    next = { ...rest, status: s.turn ? 'working' : 'idle' }
  }
  if (call.isError) return next
  switch (call.tool) {
    case 'TodoWrite': {
      const todos = Array.isArray(call.input.todos) ? (call.input.todos as Record<string, unknown>[]) : []
      return {
        ...next,
        plan: todos.map((t, i) => ({
          id: `t${i + 1}`,
          text: str(t.content) ?? '',
          status: planStatus(t.status),
          ...(str(t.activeForm) ? { active: str(t.activeForm) } : {}),
        })),
      }
    }
    case 'TaskCreate': {
      const task = (call.result as { task?: { id?: unknown } } | undefined)?.task
      const id = str(task?.id) ?? `t${next.plan.length + 1}`
      const item: PlanItem = {
        id,
        text: str(call.input.subject) ?? '',
        status: 'pending',
        ...(str(call.input.activeForm) ? { active: str(call.input.activeForm) } : {}),
      }
      return { ...next, plan: [...next.plan.filter(p => p.id !== id), item] }
    }
    case 'TaskUpdate': {
      const id = str(call.input.taskId)
      if (!id) return next
      if (call.input.status === 'deleted') return { ...next, plan: next.plan.filter(p => p.id !== id) }
      return {
        ...next,
        plan: next.plan.map(p =>
          p.id === id
            ? {
                ...p,
                ...(str(call.input.subject) ? { text: str(call.input.subject)! } : {}),
                ...(call.input.status ? { status: planStatus(call.input.status) } : {}),
                ...(str(call.input.activeForm) ? { active: str(call.input.activeForm) } : {}),
              }
            : p,
        ),
      }
    }
    default: {
      if (!call.file) return next
      const kind = call.tool === 'Read' ? 'read' : 'edit'
      if (kind === 'edit' && next.turn && !(next.turn.edited ?? []).includes(call.file)) next = { ...next, turn: { ...next.turn, edited: [...(next.turn.edited ?? []), call.file] } }
      if (next.touched[call.file] === 'edit' && kind === 'read') return next
      return { ...next, touched: { ...next.touched, [call.file]: kind } }
    }
  }
}

export function spawnAgent(s: Session, a: { id: string; label: string; type: string; at: number }): Session {
  const agents = [...s.agents.filter(x => x.id !== a.id), { id: a.id, label: a.label, type: a.type, startedAt: a.at }]
  // Keep every running agent and the most recent finished ones.
  const running = agents.filter(x => !x.endedAt)
  const room = Math.max(0, MAX_AGENTS - running.length)
  const done = room ? agents.filter(x => x.endedAt).slice(-room) : []
  return { ...s, agents: agents.filter(x => running.includes(x) || done.includes(x)) }
}

export function agentDone(s: Session, id: string, at: number): Session {
  if (!s.agents.some(a => a.id === id && !a.endedAt)) return s
  return { ...s, agents: s.agents.map(a => (a.id === id ? { ...a, endedAt: at } : a)) }
}

export function setFocus(s: Session, node: string, why: string, at: number): Session {
  return { ...s, focus: { node, at, why } }
}

const MAX_REQUESTS = 40
const MAX_BRANCHES = 20

export function setRequest(s: Session, req: string, state: RequestState): Session {
  const entries = Object.entries({ ...s.requests, [req]: state }).sort((a, b) => a[1].at - b[1].at).slice(-MAX_REQUESTS)
  return { ...s, requests: Object.fromEntries(entries) }
}

export function startBranch(s: Session, b: { req: string; nodeId?: string; question: string; agentId?: string; at: number; worktree?: string; gitBranch?: string }): Session {
  const branch: Branch = {
    req: b.req,
    question: b.question,
    status: 'running',
    startedAt: b.at,
    ...(b.nodeId ? { nodeId: b.nodeId } : {}),
    ...(b.agentId ? { agentId: b.agentId } : {}),
    ...(b.worktree ? { worktree: b.worktree, gitBranch: b.gitBranch } : {}),
  }
  return setRequest({ ...s, branches: [...s.branches.filter(x => x.req !== b.req), branch].slice(-MAX_BRANCHES) }, b.req, { status: 'running', at: b.at, how: 'branch' })
}

/** A subagent finished: when it was a branch, record its answer. */
export function finishBranch(s: Session, agentId: string, answer: string, ok: boolean, at: number): Session {
  const b = s.branches.find(x => x.agentId === agentId && x.status === 'running')
  if (!b) return s
  const done: Branch = { ...b, status: ok ? 'done' : 'failed', endedAt: at, answer: answer.slice(0, MAX_ANSWER) }
  return setRequest({ ...s, branches: s.branches.map(x => (x === b ? done : x)) }, b.req, { status: done.status, at, how: 'branch' })
}

export function adoptBranch(s: Session, req: string): Session {
  return { ...s, branches: s.branches.map(b => (b.req === req ? { ...b, adopted: true } : b)) }
}

export function updateBranch(s: Session, req: string, patch: Partial<Branch>): Session {
  return { ...s, branches: s.branches.map(b => (b.req === req ? { ...b, ...patch } : b)) }
}
