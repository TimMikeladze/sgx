// `/mindmap`: open the sgx map page beside the terminal, and a few toggles. Editing the map is
// sgx's job (the `mindmap` MCP tool for Claude, `sgx mindmap` in a shell, the page for you).
import { defineFeature, type Kit } from '../framework/index.tsx'
import { ensureServer, loadMap, openBrowser } from './live.ts'
import { flatten } from '../lib/tree.ts'

const HELP = [
  'Usage: /mindmap [subcommand]',
  '  (none) | open        open the live map (starts `sgx ui` for this project if needed)',
  '  needs                open decisions and proposed ideas waiting on you',
  '  concepts on|off      after each answer, suggest concepts the map is missing (default on)',
  'Edit the map on the page, with `sgx mindmap` in a shell, or ask Claude.',
].join('\n')

async function needs(kit: Kit): Promise<string> {
  const map = await loadMap(kit)
  if (!map) return 'The map page is not running; `/mindmap` starts it.'
  const waiting = flatten(map.tree).filter(n => (n.kind === 'decision' && n.status === 'open') || (n.kind === 'idea' && n.status === 'proposed') || n.flags.includes('suggested'))
  if (!waiting.length) return 'Nothing is waiting on you.'
  return waiting
    .map(n => `${n.kind === 'decision' ? '◆' : '✦'} ${n.label} [${n.id}]${n.note ? ` — ${n.note}` : ''}${n.options.length ? `\n    options: ${n.options.map(o => o.label).join(' | ')}` : ''}`)
    .join('\n')
}

export const mapcommand = defineFeature({
  id: 'mapcommand',
  commands: [
    {
      name: 'mindmap',
      description: 'Open the live sgx map of this project (decisions, ideas, risks, what Claude is doing)',
      argumentHint: '[open|needs|concepts on|off]',
      run: async (kit, args) => {
        const [sub = 'open', value] = args.trim().split(/\s+/)
        switch ((sub || 'open').toLowerCase()) {
          case 'open':
          case 'show': {
            const server = await ensureServer(kit, '/map')
            if ('starting' in server) return `Starting the map for this project; it opens in your browser when ready (log: ${server.log}).`
            await openBrowser(kit, `${server.url}/map`)
            return `Live map: ${server.url}/map`
          }
          case 'needs':
            return needs(kit)
          case 'concepts': {
            const on = (value ?? 'on').toLowerCase() !== 'off'
            await kit.store.set(`concepts:${await kit.project()}`, on)
            return on ? 'Concept suggestions on: new concepts appear faint on the map after each answer.' : 'Concept suggestions off.'
          }
          default:
            return HELP
        }
      },
    },
  ],
})
