// The mini mod framework: features declare commands, model tools, panes and
// system-prompt notes; mount() turns them into hooks.
//
// Features never touch `$`: the engine checks statically that `$` is only ever
// spelled `$.noun.method(...)`, so it cannot be handed to dynamic handlers.
// Instead each handler gets a Kit, a small set of closures over `$` built here.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { View } from '../../types'

export const PLUGIN = 'sgx-companion' as const
export const MODEL = 'sonnet'
const MAX_MARKDOWN = 9_500

/** Everything a feature may do. Add a method here when a feature needs a new engine capability. */
export type Kit = {
  /** Writes a view and opens its pane; false when the pane could not be placed (narrow terminal). */
  show: (paneId: string, view: { title: string; markdown: string }) => Promise<boolean>
  /** Opens a pane with whatever view it last had. */
  open: (paneId: string, title: string) => Promise<boolean>
  /** One side completion (no history, no tools); throws when the model gives no answer. */
  ask: (prompt: string, opts?: { system?: string; maxTokens?: number; model?: string }) => Promise<string>
  /**
   * Asks a copy of the main conversation (it knows what Claude knows) without touching
   * the main loop. `undefined` when there is no conversation to fork yet.
   */
  fork: (prompt: string) => Promise<string | undefined>
  /** Starts a subagent in the background; resolves its id (its answer arrives as an `onTurn` end). */
  spawn: (task: { prompt: string; description: string; subagentType?: string; cwd?: string }) => Promise<string | undefined>
  /** Queues a prompt for main Claude (runs as its own turn once the session is idle). */
  submit: (text: string) => void
  read: (path: string) => Promise<string>
  write: (path: string, text: string) => Promise<void>
  exec: (argv: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>
  /** The mouse selection in the fullscreen terminal, if any. */
  selection: () => Promise<string | undefined>
  cwd: () => Promise<string>
  /** The session's project root: where it started. Unlike cwd, a shell `cd` does not move it. */
  project: () => Promise<string>
  /** The mod's own folder (for files it ships, like the companion server). */
  root: () => string
  sleep: (ms: number) => Promise<void>
  /** Runs `fn` every `ms` until the module reloads. */
  every: (ms: number, fn: () => void) => void
  status: (text: string | undefined) => void
  toast: (text: string) => void
  exists: (path: string) => Promise<boolean>
  list: (path: string) => Promise<string[]>
  store: { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void> }
}

export type CommandReply = string | { text: string; context?: readonly string[] }

export type CommandDef = {
  name: string
  description: string
  argumentHint?: string
  run: (kit: Kit, args: string) => Promise<CommandReply>
}

export type ToolDef = {
  /** Listed to the model as mcp__sgx-companion__<name>. */
  name: string
  description: string
  inputSchema: Record<string, unknown>
  run: (kit: Kit, input: Record<string, unknown>) => Promise<string>
}

export type PaneDef = { id: string; title: string; empty?: string }

export type Feature = {
  id: string
  commands?: CommandDef[]
  tools?: ToolDef[]
  panes?: PaneDef[]
  /**
   * Static instructions appended to the system prompt. Deliberately a constant:
   * any byte that changes in the system prompt invalidates the prompt cache and
   * makes Claude re-read the whole conversation at full price.
   */
  system?: string
  /**
   * Changing data for the model (a map, a status). Runs on each user prompt and is
   * attached after it as hidden context, the end of the conversation, so the
   * cached prefix stays valid. Return undefined when nothing changed.
   */
  promptContext?: (kit: Kit) => Promise<string | undefined>
  /** Runs once when the session starts (and after each hot reload). Start timers here. */
  start?: (kit: Kit) => Promise<void>
  /**
   * Sees every built-in tool call (not this mod's own tools) twice: `start` before it runs
   * (it blocks the call, so keep it fast) and `end` after, with the result. `agentId` is set
   * for a subagent's calls.
   */
  observe?: (kit: Kit, call: ToolCall) => Promise<void>
  /** Sees each model turn start and end; `agentId` is set on a subagent's turn end. */
  onTurn?: (kit: Kit, turn: TurnEvent) => Promise<void>
  /** Sees each subagent the session starts. */
  onSpawn?: (kit: Kit, agent: { agentId?: string; description: string; subagentType: string }) => Promise<void>
}

export type ToolCall = {
  phase: 'start' | 'end'
  tool: string
  input: Record<string, unknown>
  agentId?: string
  result?: unknown
  isError: boolean
}

export type TurnEvent =
  | { phase: 'start'; turnId: string; text: string }
  | { phase: 'end'; turnId: string; answer: string; durationMs: number; reason: string; agentId?: string }

export const defineFeature = (feature: Feature): Feature => feature

export const toolName = (name: string): `mcp__${typeof PLUGIN}__${string}` => `mcp__${PLUGIN}__${name}`

const views = atom({ plugin: 'sgx-companion', key: 'views' } as const, {} as Record<string, View>)

function makeKit($: EngineInterface): Kit {
  return {
    show: async (paneId, view) => {
      const now = await $.clock.now()
      await update($, views, all => ({ ...all, [paneId]: { ...view, updatedAt: now } }))
      const opened = await $.ui.open({ id: paneId, title: view.title })
      return opened.isPlaced
    },
    open: async (paneId, title) => (await $.ui.open({ id: paneId, title })).isPlaced,
    ask: async (prompt, opts = {}) => {
      const r = await $.model.complete({
        model: opts.model ?? MODEL,
        prompt,
        maxTokens: opts.maxTokens ?? 4000,
        timeoutMs: 180_000,
        ...(opts.system ? { system: opts.system } : {}),
      })
      if (!r.isAnswered) throw new Error(`model call failed (${r.reason})`)
      return r.text
    },
    fork: async prompt => {
      const r = await $.model.fork({ prompt })
      if (r.isAnswered) return r.text
      if (r.reason === 'nothing-to-fork') return undefined
      throw new Error(`fork failed (${r.reason})`)
    },
    spawn: async task =>
      (await $.agent.spawn({ prompt: task.prompt, description: task.description, subagentType: task.subagentType ?? 'Explore', ...(task.cwd ? { cwd: task.cwd } : {}) })).agentId,
    // A command.run hook may not submit directly (the prompt would wait on the hook's own
    // dispatch, and the engine refuses it), so the submit runs from a timer just after.
    submit: text => {
      $.clock.after(50, () =>
        $.prompt.submit({ text }).catch(err => $.ui.toast(`sgx-companion: could not prompt Claude (${String(err).slice(0, 80)})`)),
      )
    },
    read: path => $.fs.read(path),
    write: (path, text) => $.fs.write(path, text),
    exec: argv => $.process.run(argv),
    selection: async () => (await $.ui.selection())?.text,
    cwd: () => $.session.cwd(),
    project: () => $.session.root(),
    root: () => $.plugin.root,
    sleep: ms => $.clock.sleep(ms),
    every: (ms, fn) => void $.clock.every(ms, fn),
    status: text => $.ui.status(text),
    toast: text => $.ui.toast(text),
    exists: async path => {
      try {
        await $.fs.stat(path)
        return true
      } catch {
        return false
      }
    },
    list: async path => (await $.fs.list(path)).map(entry => entry.name),
    store: { get: key => $.store.get(key), set: (key, value) => $.store.set(key, value) },
  }
}

async function fireTurn($: EngineInterface, hooks: NonNullable<Feature['onTurn']>[], turn: TurnEvent): Promise<void> {
  const kit = makeKit($)
  for (const hook of hooks) await hook(kit, turn).catch(() => undefined)
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** Wires every feature into the hooks registrar. Call it from `register`. */
export function mount(on: On, features: Feature[]): void {
  const commands = features.flatMap(f => f.commands ?? [])
  const tools = features.flatMap(f => f.tools ?? [])
  const panes = features.flatMap(f => f.panes ?? [])
  const system = features.flatMap(f => (f.system ? [f.system] : [])).join('\n\n')
  const contexts = features.flatMap(f => (f.promptContext ? [f.promptContext] : []))
  const starts = features.flatMap(f => (f.start ? [f.start] : []))
  const observers = features.flatMap(f => (f.observe ? [f.observe] : []))
  const turnHooks = features.flatMap(f => (f.onTurn ? [f.onTurn] : []))
  const spawnHooks = features.flatMap(f => (f.onSpawn ? [f.onSpawn] : []))

  on('session.start', async ($, e, next) => {
    for (const c of commands) {
      await $.command.register({
        name: c.name,
        description: c.description,
        ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
      })
    }
    for (const t of tools) {
      await $.tool.register({ name: t.name, description: t.description, inputSchema: t.inputSchema })
    }
    const kit = makeKit($)
    for (const start of starts) await start(kit).catch(err => $.ui.log(`${PLUGIN}: start failed: ${errorText(err)}`))
    return next(e)
  })

  if (observers.length) {
    on('tool.call', async ($, e, next) => {
      if (String(e.tool).startsWith(`mcp__${PLUGIN}__`)) return next(e)
      const { tool, tool_use_id: _id, agentId, ...input } = e as Record<string, unknown>
      const base = { tool: String(tool), input, ...(typeof agentId === 'string' ? { agentId } : {}) }
      const kit = makeKit($)
      for (const observe of observers) await observe(kit, { ...base, phase: 'start', isError: false }).catch(() => undefined)
      const ran = await next(e)
      const done: ToolCall = { ...base, phase: 'end', isError: 'deny' in ran && !!ran.deny ? true : ran.isError === true, result: ran.result }
      for (const observe of observers) await observe(kit, done).catch(() => undefined)
      return ran
    })
  }

  if (turnHooks.length) {
    on('turn.start', async ($, e, next) => {
      const r = await next(e)
      await fireTurn($, turnHooks, { phase: 'start', turnId: e.turnId, text: e.text })
      return r
    })
    on('turn.complete', async ($, e, next) => {
      const r = await next(e)
      await fireTurn($, turnHooks, {
        phase: 'end',
        turnId: e.turnId,
        answer: e.answer,
        durationMs: e.durationMs,
        reason: e.reason,
        ...(e.agentId ? { agentId: e.agentId } : {}),
      })
      return r
    })
  }

  if (spawnHooks.length) {
    on('agent.spawn', async ($, e, next) => {
      const r = await next(e)
      const kit = makeKit($)
      const agent = { description: e.description, subagentType: e.subagentType, ...(r.agentId ? { agentId: r.agentId } : {}) }
      for (const hook of spawnHooks) await hook(kit, agent).catch(() => undefined)
      return r
    })
  }

  for (const c of commands) {
    on('command.run', { command: c.name }, async ($, e) => {
      try {
        const reply = await c.run(makeKit($), e.args)
        return typeof reply === 'string' ? { text: reply } : reply
      } catch (err) {
        return { text: `/${c.name} failed: ${errorText(err)}` }
      }
    })
  }

  for (const t of tools) {
    // A RegExp filter: the generated MCP types list only the tools known when they were written.
    on('tool.call', { tool: new RegExp(`^${toolName(t.name)}$`) }, async ($, e) => {
      const { tool: _tool, tool_use_id: _id, ...input } = e as Record<string, unknown>
      try {
        return { result: await t.run(makeKit($), input) }
      } catch (err) {
        return { deny: `${t.name} failed: ${errorText(err)}` }
      }
    })
  }

  for (const p of panes) {
    on('ui.render', { component: 'Pane', requestId: p.id }, async ($, e) => {
      const { Box, Text, Button, Markdown } = $.ui.resolve(e)
      const view = (await read($, views))[p.id]
      const body = view?.markdown ?? p.empty ?? 'Nothing here yet.'
      const text = body.length > MAX_MARKDOWN ? body.slice(0, MAX_MARKDOWN) + '\n\n… (truncated)' : body
      return (
        <Box flexDirection="column">
          <Markdown key="body" text={text} />
          <Box flexDirection="row" gap={1}>
            <Button
              key="copy"
              label="Copy"
              hotkey="c"
              onPress={press => void $.ui.copy({ text: body, surface: press.surface })}
            />
            <Button key="close" label="Close" hotkey="x" role="dismiss" onPress={() => $.ui.close({ id: p.id })} />
            {view && <Text dimColor>{view.title}</Text>}
          </Box>
        </Box>
      )
    })
  }

  if (system) {
    on('prompt.compose', async ($, e, next) => {
      const res = await next(e)
      return { sections: [...res.sections, { id: `${PLUGIN}:guide`, text: system, scope: 'session' }] }
    })
  }

  if (contexts.length) {
    on('prompt.submit', async ($, e, next) => {
      const kit = makeKit($)
      const notes = (await Promise.all(contexts.map(c => c(kit).catch(() => undefined)))).filter(
        (s): s is string => !!s,
      )
      return notes.length ? next({ ...e, context: [...(e.context ?? []), ...notes] }) : next(e)
    })
  }
}
