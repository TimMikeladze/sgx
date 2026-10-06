// The Claude-only half of sgx (docs/map.md §8). sgx owns the map, its storage
// and the page; this feature tells the page what Claude is doing (turn, plan, subagents, live
// ticker, timeline) and answers the page's requests that need Claude Code itself: side questions
// on a fork of the session, branches run by subagents, prototypes in worktrees, and main-loop
// prompts. Everything reaches sgx through the `sgx ui` server for the project (lib/client.ts).
import { defineFeature, type Kit } from '../framework/index.tsx'
import { describeToolCall, type FeedEvent } from '../lib/feed.ts'
import { toMermaid } from '../lib/diagram.ts'
import { call, parseUiInfo, sgxCommand, uiFile } from '../lib/client.ts'
import { describeNode, findNode, flatten, toOutline, type MapView, type NodeKind } from '../lib/tree.ts'
import { adoptPrompt, branchPrompt, conceptsPrompt, parseConcepts, parseNumstat, parseStale, prototypePrompt, similar, stalePrompt, parseNodeList, parseSideDiagram, sidePrompt, type SideKind } from '../lib/side.ts'
import {
  adoptBranch,
  agentDone,
  emptySession,
  finishBranch,
  setRequest,
  startBranch,
  updateBranch,
  endTurn,
  parseSession,
  relPath,
  reqMarker,
  spawnAgent,
  startTurn,
  toolFinished,
  toolStarted,
  type Session,
} from '../lib/session.ts'

/** The sgx MCP server's map tool, which Claude uses to edit the map. */
export const MAP_TOOL = 'mcp__sgx__mindmap'

// ---- the server ------------------------------------------------------------------------------

/** Servers seen answering recently, by URL: the liveness probe runs at most every 5 s. */
const alive = new Map<string, number>()

/** The running `sgx ui` for this project, if any. */
export async function serverUrl(kit: Kit): Promise<string | undefined> {
  let info
  try {
    info = parseUiInfo(await kit.read(uiFile(await kit.project())))
  } catch {
    return undefined
  }
  if (!info) return undefined
  const seen = alive.get(info.url)
  if (seen !== undefined && Date.now() - seen < 5000) return info.url
  if (!(await call(kit.exec, info.url, 'repos'))) {
    alive.delete(info.url)
    return undefined
  }
  alive.set(info.url, Date.now())
  return info.url
}

/** True while the page has a server to talk to. */
export const browserLive = async (kit: Kit) => (await serverUrl(kit)) !== undefined

/** Starts `sgx ui` for this project unless one runs; resolves its URL. */
/**
 * The running map server, or start one. A hook has a 10 s budget and `kit.sleep` spends it, while
 * `sgx ui` on a cold start or a large repository can take longer. So this never waits for the
 * server: it starts it and returns `starting`, and the shell it started it from opens `open`
 * (a page path) in the browser once `.sgx/ui.json` names the new server.
 */
export async function ensureServer(kit: Kit, open?: string): Promise<{ url: string } | { starting: true; log: string }> {
  const existing = await serverUrl(kit)
  if (existing) return { url: existing }
  const root = await kit.project()
  let mcp: string | undefined
  try {
    mcp = await kit.read(`${root}/.mcp.json`)
  } catch {
    // no .mcp.json: sgx on PATH (the plugin puts its own bin/sgx there)
  }
  const cmd = [...sgxCommand(mcp), 'ui', '--port', '0', '--root', root]
  const log = `${root}/.sgx/ui.log`
  const script = [
    'root=$1; log=$2; page=$3; shift 3',
    // ui.json names a server that did not answer: drop it so the wait below sees the new one.
    'mkdir -p "$root/.sgx"; rm -f "$root/.sgx/ui.json"',
    'nohup "$@" >"$log" 2>&1 &',
    '[ -z "$page" ] && exit 0',
    '( i=0; while [ $i -lt 240 ]; do',
    '    url=$(sed -n \'s/.*"url":"\\([^"]*\\)".*/\\1/p\' "$root/.sgx/ui.json" 2>/dev/null)',
    '    if [ -n "$url" ]; then open "$url$page" 2>/dev/null || xdg-open "$url$page"; break; fi',
    '    sleep 0.5; i=$((i+1))',
    '  done ) >/dev/null 2>&1 &',
  ].join('\n')
  const started = await kit.exec(['sh', '-c', script, 'sh', root, log, open ?? '', ...cmd])
  if (started.exitCode !== 0) throw new Error(`could not start sgx ui: ${started.stderr.trim()}`)
  return { starting: true, log }
}

export async function openBrowser(kit: Kit, url: string): Promise<void> {
  const mac = await kit.exec(['open', url])
  if (mac.exitCode !== 0) await kit.exec(['xdg-open', url])
}

/** POST to the server; silently nothing when it is not running. */
async function post<T = unknown>(kit: Kit, path: string, body: unknown): Promise<T | undefined> {
  const url = await serverUrl(kit)
  return url ? call<T>(kit.exec, url, path, body) : undefined
}

export async function loadMap(kit: Kit): Promise<MapView | undefined> {
  const url = await serverUrl(kit)
  return url ? call<MapView>(kit.exec, url, 'map') : undefined
}

// ---- session ---------------------------------------------------------------------------------

const sessionKey = async (kit: Kit) => `session:${await kit.project()}`

export async function loadSession(kit: Kit): Promise<Session> {
  const v = await kit.store.get(await sessionKey(kit))
  return typeof v === 'string' ? parseSession(v) : emptySession()
}

/** Applies a reducer to the session, keeps it in the plugin store and sends it to the page. */
export async function updateSession(kit: Kit, fn: (s: Session) => Session): Promise<Session> {
  const before = await loadSession(kit)
  const after = fn(before)
  if (after !== before) {
    await kit.store.set(await sessionKey(kit), JSON.stringify(after))
    await post(kit, 'agent/session', { session: after })
  }
  return after
}

/** `turnId` undefined stamps the running turn; null stamps none (side answers are not part of a turn). */
export async function pushFeed(kit: Kit, event: Omit<FeedEvent, 'id' | 'at' | 'turnId'>, turnId?: string | null): Promise<void> {
  if (!(await browserLive(kit))) return
  const turn = turnId === null ? undefined : (turnId ?? (await loadSession(kit)).turn?.id)
  await post(kit, 'agent/feed', { ...event, ...(turn ? { turnId: turn } : {}) })
}

/** Attaches a write-up or diagram to a node when `nodeRef` names one; returns the node id or undefined. */
export async function attachToNode(kit: Kit, nodeRef: unknown, patch: { doc?: string; mermaid?: string }): Promise<string | undefined> {
  if (typeof nodeRef !== 'string' || !nodeRef.trim()) return undefined
  const map = await loadMap(kit)
  const node = map && findNode(map.tree, nodeRef)
  if (!node || node.id === 'root') return undefined
  const r = await post<{ ok: boolean }>(kit, 'agent/node', { node: node.id, ...patch, focus: true })
  return r?.ok ? node.id : undefined
}

// ---- page requests ---------------------------------------------------------------------------

export type InboxRequest = {
  kind: 'explain' | 'diagram' | 'ask' | 'map' | 'ideas' | 'risks' | 'prompt' | 'decide' | 'accept' | 'branch' | 'adopt' | 'discard'
  prototype?: boolean
  mode?: 'side' | 'main'
  branch?: string
  req?: string
  nodeId?: string
  nodeIds?: string[]
  question?: string
  choice?: string
}

/** Turns a page request into a prompt for main Claude. */
export function requestPrompt(map: MapView, req: InboxRequest): string | undefined {
  const node = req.nodeId ? findNode(map.tree, req.nodeId) : undefined
  const about = node ? `the ${describeNode(map.tree, node.id)} part of this codebase` : 'this codebase'
  const attach = node ? ` Pass node "${node.id}" so it attaches to that node.` : ''
  const from = `From the codemap page${req.req ? ` ${reqMarker(req.req)}` : ''}:`
  switch (req.kind) {
    case 'explain':
      return `${from} explain ${about}. Read the relevant code first, then call mcp__sgx__explain with the write-up.${attach} Reply in chat with one line.`
    case 'diagram':
      return `${from} draw a diagram of ${about}. Read the relevant code, then call mcp__sgx__diagram.${attach} Reply in chat with one line.`
    case 'map':
      return `${from} explore ${about} and expand the mind map under it with ${MAP_TOOL} (add child nodes with notes, anchored to their symbols or files). Reply in chat with one line.`
    case 'ideas':
      return `${from} suggest 2-4 concrete improvements or alternatives for ${about}. Read the code first. Add each as a ${MAP_TOOL} node with kind "idea"${node ? ` under node "${node.id}"` : ''}, a one-line note on the benefit and the files it touches. Do not implement them. Reply in chat with one line.`
    case 'risks':
      return `${from} review ${about} for risks: bugs, edge cases, security, performance, missing tests. Read the code first. Add each real finding as a ${MAP_TOOL} node with kind "risk"${node ? ` under node "${node.id}"` : ''}, a one-line note and its files. Reply in chat with one line.`
    case 'ask':
      return req.question?.trim() ? `${from} about ${about}: ${req.question.trim()}\nAnswer by calling mcp__sgx__explain.${attach} Reply in chat with one line.` : undefined
    case 'prompt': {
      const text = req.question?.trim()
      if (!text) return undefined
      const ids = [...new Set([...(req.nodeId ? [req.nodeId] : []), ...(req.nodeIds ?? [])])]
      const context = ids.map(id => describeNode(map.tree, id)).filter(Boolean)
      return context.length ? `${from} ${text}\n\n(Map context: ${context.join('; ')}.)` : `${from} ${text}`
    }
    case 'decide':
      return node && req.choice
        ? `${from} for the decision ${describeNode(map.tree, node.id)} I chose "${req.choice}". The map already records it. Take it into account and carry on; if this changes work you are doing or planned, say how in one line.`
        : undefined
    case 'accept':
      return node ? `${from} go ahead with the idea ${describeNode(map.tree, node.id)}. Implement it, then update that node's note with ${MAP_TOOL} to say what changed.` : undefined
    default:
      return undefined
  }
}

const SIDE_KINDS: SideKind[] = ['explain', 'diagram', 'map', 'ideas', 'risks', 'ask', 'prompt']
const CHILD_KIND: Partial<Record<SideKind, NodeKind>> = { ideas: 'idea', risks: 'risk' }

const aboutOf = (map: MapView, req: InboxRequest) => {
  const ids = [...new Set([...(req.nodeId ? [req.nodeId] : []), ...(req.nodeIds ?? [])])]
  const parts = ids.map(id => describeNode(map.tree, id)).filter(Boolean)
  return parts.length ? parts.join('; ') : 'the whole project'
}

/** Answers a page request on a fork of the session and files the answer on the map. */
async function answerOnSide(kit: Kit, map: MapView, req: InboxRequest & { req: string }): Promise<void> {
  const kind = req.kind as SideKind
  await updateSession(kit, s => setRequest(s, req.req, { status: 'running', at: Date.now(), how: 'side' }))
  try {
    const node = req.nodeId ? findNode(map.tree, req.nodeId) : undefined
    const reply = await kit.fork(sidePrompt(kind, aboutOf(map, req), req.question))
    if (reply === undefined) {
      // No conversation to fork yet: main Claude answers instead.
      const prompt = requestPrompt(map, req)
      if (prompt) kit.submit(prompt)
      await updateSession(kit, s => setRequest(s, req.req, { status: 'running', at: Date.now(), how: 'main' }))
      return
    }
    const label = node?.label ?? 'the project'
    let event: Omit<FeedEvent, 'id' | 'at' | 'turnId'>
    if (kind === 'diagram') {
      const d = parseSideDiagram(reply)
      if (!d?.nodes.length) throw new Error('the side answer had no diagram')
      const mermaid = toMermaid(d)
      if (node) await attachToNode(kit, node.id, { mermaid })
      event = { kind: 'diagram', title: d.title ?? `Diagram of ${label}`, mermaid, ...(node ? { nodeId: node.id } : {}) }
    } else if (kind === 'map' || kind === 'ideas' || kind === 'risks') {
      const drafts = parseNodeList(reply)
      for (const d of drafts) await post(kit, 'agent/node', { add: d.label, parent: node?.id ?? 'root', note: d.note, files: d.files, ...(CHILD_KIND[kind] ? { kind: CHILD_KIND[kind] } : {}) })
      const noun = kind === 'map' ? 'subtopic' : kind === 'ideas' ? 'idea' : 'risk'
      const title = drafts.length ? `added ${drafts.length} ${noun}${drafts.length > 1 ? 's' : ''} under "${label}"` : `no ${noun}s found for "${label}"`
      event = { kind: 'side', title, body: drafts.map(d => `- **${d.label}**${d.note ? `: ${d.note}` : ''}`).join('\n'), ...(node ? { nodeId: node.id } : {}) }
    } else {
      const heading = kind === 'explain' ? `Explain ${label}` : (req.question ?? '').slice(0, 80)
      if (node) await attachToNode(kit, node.id, { doc: kind === 'explain' ? reply : `**Q: ${req.question ?? ''}**\n\n${reply}` })
      event = { kind: 'side', title: heading, body: reply, ...(node ? { nodeId: node.id } : {}) }
    }
    await pushFeed(kit, event, null)
    await updateSession(kit, s => setRequest(s, req.req, { status: 'done', at: Date.now(), how: 'side' }))
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    await updateSession(kit, s => setRequest(s, req.req, { status: 'failed', at: Date.now(), how: 'side', error }))
  }
}

const git = (kit: Kit, cwd: string, args: string[]) => kit.exec(['git', '-C', cwd, ...args])

/**
 * Starts a branch: a read-only Explore subagent, or for a prototype, a general-purpose one working in
 * its own git worktree (`sgx/<req>` under `.sgx/worktrees`), so it can write code without touching the
 * main working tree.
 */
async function startBranchFor(kit: Kit, map: MapView, req: InboxRequest & { req: string }): Promise<void> {
  const question = req.question?.trim()
  if (!question) return
  try {
    const about = aboutOf(map, req)
    let worktree: string | undefined
    let gitBranch: string | undefined
    if (req.prototype) {
      const root = await kit.project()
      if ((await git(kit, root, ['rev-parse', '--verify', 'HEAD'])).exitCode !== 0) throw new Error('prototype branches need a commit to branch from')
      worktree = `${root}/.sgx/worktrees/${req.req}`
      gitBranch = `sgx/${req.req}`
      const added = await git(kit, root, ['worktree', 'add', '-b', gitBranch, worktree, 'HEAD'])
      if (added.exitCode !== 0) throw new Error(`git worktree add failed: ${added.stderr.trim().slice(0, 200)}`)
    }
    const agentId = await kit.spawn(
      worktree
        ? { prompt: prototypePrompt(about, question, worktree), description: `Prototype: ${question.slice(0, 40)}`, subagentType: 'general-purpose', cwd: worktree }
        : { prompt: branchPrompt(about, question), description: `Branch: ${question.slice(0, 40)}`, subagentType: 'Explore' },
    )
    if (!agentId) throw new Error('the subagent did not start')
    await updateSession(kit, s => startBranch(s, { req: req.req, question, agentId, at: Date.now(), ...(req.nodeId ? { nodeId: req.nodeId } : {}), ...(worktree ? { worktree, gitBranch } : {}) }))
    await pushFeed(kit, { kind: 'branch', title: `${worktree ? 'Prototype' : 'Branch'} started: ${question}`, ...(req.nodeId ? { nodeId: req.nodeId } : {}) }, null)
  } catch (err) {
    await updateSession(kit, s => setRequest(s, req.req, { status: 'failed', at: Date.now(), how: 'branch', error: err instanceof Error ? err.message : String(err) }))
  }
}

async function discard(kit: Kit, req: InboxRequest & { req: string }): Promise<void> {
  const branch = (await loadSession(kit)).branches.find(b => b.req === req.branch)
  if (!branch) return
  const root = await kit.project()
  if (branch.worktree) await git(kit, root, ['worktree', 'remove', '--force', branch.worktree])
  if (branch.gitBranch) await git(kit, root, ['branch', '-D', branch.gitBranch])
  await updateSession(kit, s => updateBranch(s, branch.req, { discarded: true }))
}

async function recordPrototype(kit: Kit, req: string, worktree: string): Promise<void> {
  await git(kit, worktree, ['add', '-A', '-N', '.'])
  const r = await git(kit, worktree, ['diff', 'HEAD', '--numstat'])
  await updateSession(kit, s => updateBranch(s, req, { diffStat: parseNumstat(r.stdout) }))
}

async function adopt(kit: Kit, map: MapView, req: InboxRequest & { req: string }): Promise<void> {
  const branch = (await loadSession(kit)).branches.find(b => b.req === req.branch)
  if (!branch?.answer) return
  const about = branch.nodeId ? aboutOf(map, { kind: 'adopt', nodeId: branch.nodeId }) : 'the whole project'
  const code = branch.worktree
    ? `\n\nThe prototype's code is in the git worktree ${branch.worktree} (branch ${branch.gitBranch}). Review it with \`git -C ${branch.worktree} diff HEAD\`, bring the changes into the main working tree (for example \`git -C ${branch.worktree} add -A && git -C ${branch.worktree} diff --cached HEAD --binary | git apply\`), adapt them, and run the tests.`
    : ''
  kit.submit(`${reqMarker(req.req)} ${adoptPrompt(about, branch.question, branch.answer)}${code}`)
  await updateSession(kit, s => adoptBranch(s, branch.req))
}

/** Take the page's pending requests and route each: branch, adopt, discard, side fork, or a main turn. */
export async function drainInbox(kit: Kit): Promise<void> {
  const url = await serverUrl(kit)
  if (!url) return
  const claimed = await call<{ requests: (InboxRequest & { req: string })[] }>(kit.exec, url, 'agent/claim', {})
  const requests = claimed?.requests ?? []
  if (!requests.length) return
  const map = await loadMap(kit)
  if (!map) return
  for (const req of requests) {
    if (req.kind === 'branch') void startBranchFor(kit, map, req)
    else if (req.kind === 'adopt') void adopt(kit, map, req)
    else if (req.kind === 'discard') void discard(kit, req)
    else if (req.mode === 'side' && SIDE_KINDS.includes(req.kind as SideKind)) void answerOnSide(kit, map, req)
    else {
      const prompt = requestPrompt(map, req)
      if (prompt) kit.submit(prompt)
    }
  }
}

// ---- after a turn ----------------------------------------------------------------------------

/** Nodes whose anchored code changed (sgx marks them stale): a cheap call checks each note still holds. */
async function checkNotes(kit: Kit): Promise<void> {
  const url = await serverUrl(kit)
  const map = await loadMap(kit)
  if (!url || !map) return
  const changed = [...new Set(map.stale.filter(s => s.state === 'changed').map(s => s.node))]
  for (const id of changed.slice(0, 3)) {
    const node = findNode(map.tree, id)
    if (!node?.note || node.proposedNote) continue
    const detail = await call<{ changes: { diff: string } }>(kit.exec, url, `map/node/${encodeURIComponent(id)}`)
    const diff = detail?.changes.diff ?? ''
    if (!diff.trim()) continue
    const verdict = parseStale(await kit.ask(stalePrompt(node.label, node.note, diff), { model: 'haiku', maxTokens: 200 }))
    if (verdict?.stale && verdict.note !== node.note) await post(kit, 'agent/node', { node: id, proposedNote: verdict.note })
  }
}

/** After a main turn: a cheap side call proposes concepts the map is missing, as suggested nodes. */
async function suggestConcepts(kit: Kit, answer: string): Promise<void> {
  if ((await kit.store.get(`concepts:${await kit.project()}`)) === false) return
  const map = await loadMap(kit)
  if (!map) return
  const nodes = flatten(map.tree)
  // Enough unreviewed suggestions already: wait for the person to keep or dismiss them.
  if (nodes.filter(n => n.flags.includes('suggested')).length >= 4) return
  const reply = await kit.ask(conceptsPrompt(toOutline(map.tree), answer), { model: 'haiku', maxTokens: 600 })
  const known = nodes.map(n => `${n.label} ${n.note}`)
  const added: string[] = []
  for (const c of parseConcepts(reply)) {
    if (known.some(k => similar(k, `${c.label} ${c.note ?? ''}`))) continue
    const parent = findNode(map.tree, c.parent) ? c.parent : 'root'
    const r = await post<{ ok: boolean }>(kit, 'agent/node', { add: c.label, parent, note: c.note, files: c.files, suggested: true })
    if (r?.ok) {
      known.push(`${c.label} ${c.note ?? ''}`)
      added.push(c.label)
    }
  }
  if (added.length) await pushFeed(kit, { kind: 'map', title: `suggested ${added.map(l => `"${l}"`).join(', ')}` }, null)
}

const filePath = (input: Record<string, unknown>) => (typeof input.file_path === 'string' ? input.file_path : undefined)

export const live = defineFeature({
  id: 'live',
  start: async kit => {
    // A session that died mid-turn would otherwise show "working" forever.
    await updateSession(kit, s => (s.status === 'idle' ? s : { ...s, status: 'idle', turn: undefined, question: undefined }))
    let busy = false
    kit.every(1500, () => {
      if (busy) return
      busy = true
      void drainInbox(kit).finally(() => {
        busy = false
      })
    })
  },
  observe: async (kit, c) => {
    if (c.agentId) return // the page follows the main loop; subagents show as agents
    const root = await kit.project()
    const raw = filePath(c.input)
    const file = raw ? relPath(root, raw) : undefined
    if (c.phase === 'start') {
      const line = describeToolCall(c.tool, c.input)
      const title = line ? (file ? line.title.replace(raw!, file) : line.title) : undefined
      const s = await updateSession(kit, s => toolStarted(s, { tool: c.tool, input: c.input, ...(title ? { title } : {}), ...(file ? { file } : {}), at: Date.now() }))
      if (title) await pushFeed(kit, { kind: 'activity', title, ...(file ? { file } : {}) }, s.turn?.id)
      return
    }
    await updateSession(kit, s => toolFinished(s, { tool: c.tool, input: c.input, result: c.result, isError: c.isError, ...(file ? { file } : {}) }))
  },
  onTurn: async (kit, turn) => {
    if (turn.phase === 'end' && turn.agentId) {
      const now = Date.now()
      const before = await loadSession(kit)
      const branch = before.branches.find(b => b.agentId === turn.agentId && b.status === 'running')
      await updateSession(kit, s => finishBranch(agentDone(s, turn.agentId!, now), turn.agentId!, turn.answer, turn.reason === 'answer' && !!turn.answer.trim(), now))
      if (branch?.worktree) await recordPrototype(kit, branch.req, branch.worktree).catch(() => undefined)
      if (branch) await pushFeed(kit, { kind: 'branch', title: `Branch finished: ${branch.question}`, body: turn.answer.slice(0, 6000), ...(branch.nodeId ? { nodeId: branch.nodeId } : {}) }, null)
      return
    }
    if (turn.phase === 'start') {
      await updateSession(kit, s => startTurn(s, { id: turn.turnId, text: turn.text, at: Date.now() }))
      if (turn.text.trim()) await pushFeed(kit, { kind: 'prompt', title: turn.text.slice(0, 600) }, turn.turnId)
      return
    }
    const edited = (await loadSession(kit)).turn?.edited ?? []
    const s = await updateSession(kit, s => endTurn(s, { answer: turn.answer, durationMs: turn.durationMs, reason: turn.reason, at: Date.now() }))
    if (!(await browserLive(kit))) return
    await post(kit, 'agent/snapshot', { prompt: s.last?.prompt ?? '' })
    if (edited.length) void checkNotes(kit).catch(() => undefined)
    const answer = s.last?.answer ?? ''
    await pushFeed(kit, { kind: 'answer', title: turn.reason === 'answer' ? 'Claude answered' : `Turn ended (${turn.reason})`, ...(answer ? { body: answer } : {}) }, turn.turnId)
    if (turn.reason === 'answer' && answer.length > 150) void suggestConcepts(kit, answer).catch(() => undefined)
  },
  onSpawn: async (kit, agent) => {
    if (!agent.agentId) return
    await updateSession(kit, s => spawnAgent(s, { id: agent.agentId!, label: agent.description, type: agent.subagentType, at: Date.now() }))
  },
})
