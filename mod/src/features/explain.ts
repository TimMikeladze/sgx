import { defineFeature, toolName, type Kit } from '../framework/index.tsx'
import { attachToNode, browserLive, pushFeed } from './companion.ts'
import { MODES, buildPrompt, describeTarget, parseExplainArgs, sliceLines, type Mode } from '../lib/explain.ts'

export const PANE = 'explain'

const HELP = [
  'Usage: /explain [mode] [target]',
  `  modes:   ${Object.keys(MODES).join(', ')} (default overview)`,
  '  /explain show opens the pane again; /explain help prints this',
  '  target:  path, path:10-40, diff, free text (Claude investigates), or nothing to use the mouse selection',
].join('\n')

/** Sends an explanation to the browser companion when it is open, else to the terminal pane. */
export async function publish(kit: Kit, title: string, markdown: string, nodeRef?: unknown): Promise<'browser' | 'pane' | 'none'> {
  const nodeId = await attachToNode(kit, nodeRef, { doc: markdown })
  if (await browserLive(kit)) {
    await pushFeed(kit, { kind: 'explain', title, body: markdown, ...(nodeId ? { nodeId } : {}) })
    return 'browser'
  }
  return (await kit.show(PANE, { title, markdown })) ? 'pane' : 'none'
}

async function present(kit: Kit, mode: Mode, subject: string, markdown: string): Promise<string> {
  const where = await publish(kit, `Explain · ${mode} · ${subject}`, markdown)
  return where === 'none' ? markdown : `Explanation (${mode}) of ${subject} is in the ${where === 'browser' ? 'browser companion' : 'Explain pane'}.`
}

export const explain = defineFeature({
  id: 'explain',
  panes: [{ id: PANE, title: 'Explain', empty: 'Run `/explain <path>` or select code and run `/explain`.' }],
  commands: [
    {
      name: 'explain',
      description: 'Explain code: a file, a line range, the diff, the selection or a concept',
      argumentHint: '[overview|eli5|deep|lines|why|flow|review] [path[:a-b]|diff|question]',
      run: async (kit, args) => {
        if (args.trim() === 'help' || args.trim() === 'modes') return HELP
        if (args.trim() === 'show') {
          await kit.open(PANE, 'Explain')
          return 'Explain pane opened.'
        }
        const { mode, target } = parseExplainArgs(args)
        const subject = describeTarget(target)

        if (target.kind === 'text') {
          kit.submit(
            [
              `Explain "${target.text}" in this codebase. ${MODES[mode]}`,
              'Investigate the code as needed, then call',
              `${toolName('explain')} with a title and the Markdown write-up so it shows in the Explain pane.`,
              'Reply in chat with only a 2-line summary.',
            ].join(' '),
          )
          return `Asked Claude to explain "${subject}" (${mode}).`
        }

        let body: string
        let kind = 'code'
        if (target.kind === 'file') {
          body = sliceLines(await kit.read(target.path), target.start, target.end)
          kind = `code from ${subject}`
        } else if (target.kind === 'diff') {
          const r = await kit.exec(['git', 'diff', 'HEAD'])
          if (r.exitCode !== 0) return `git diff failed: ${r.stderr.trim()}`
          if (!r.stdout.trim()) return 'No changes against HEAD.'
          body = r.stdout.slice(0, 60_000)
          kind = 'uncommitted change (unified diff): what changed and why it matters'
        } else {
          const selected = await kit.selection()
          if (!selected?.trim()) return `Nothing selected.\n${HELP}`
          body = selected
          kind = 'selected code'
        }

        return present(kit, mode, subject, await kit.ask(buildPrompt(mode, kind, body)))
      },
    },
  ],
  tools: [
    {
      name: 'explain',
      description:
        "Show an explanation in the user's Explain pane beside the chat. Use for longer walkthroughs of code, concepts or changes so the chat stays short. Markdown supported.",
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short title, e.g. "Auth flow"' },
          markdown: { type: 'string', description: 'The explanation in Markdown (≤ 9000 chars)' },
          node: { type: 'string', description: 'Mind-map node id this explains (attaches it to the node)' },
        },
        required: ['title', 'markdown'],
      },
      run: async (kit, input) => {
        const title = String(input.title ?? 'Explanation')
        const markdown = String(input.markdown ?? '')
        if (!markdown.trim()) throw new Error('markdown is empty')
        const where = await publish(kit, title, markdown, input.node)
        return where === 'none' ? `Saved "${title}"; the user can open it with /explain show.` : `Shown in the ${where === 'browser' ? 'browser companion' : 'Explain pane'} as "${title}".`
      },
    },
  ],
})
