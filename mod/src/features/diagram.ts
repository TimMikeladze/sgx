import { defineFeature, toolName, type Kit } from '../framework/index.tsx'
import { normalize, parseDiagramJson, toAscii, toMarkdown, toMermaid, type Diagram } from '../lib/diagram.ts'
import { attachToNode, browserLive, pushFeed } from './companion.ts'
import { sliceLines } from '../lib/explain.ts'

export const PANE = 'diagram'

/** Browser companion when open, else the terminal pane. */
async function publish(kit: Kit, d: Diagram, title: string, nodeRef?: unknown): Promise<boolean> {
  const mermaid = toMermaid(d)
  const nodeId = await attachToNode(kit, nodeRef, { mermaid })
  if (await browserLive(kit)) {
    await pushFeed(kit, { kind: 'diagram', title, mermaid, body: toAscii(d), ...(nodeId ? { nodeId } : {}) })
    return true
  }
  return kit.show(PANE, { title, markdown: toMarkdown({ ...d, title }) })
}

const SCHEMA_HINT =
  'Reply with ONLY a JSON object: {"title": string, "nodes": [{"id": string, "label": string}], "edges": [{"from": id, "to": id, "label"?: string}]}. ' +
  'Use 3-15 nodes with short labels (≤ 3 words). Edges point from caller/producer to callee/consumer.'

export const diagram = defineFeature({
  id: 'diagram',
  panes: [{ id: PANE, title: 'Diagram', empty: 'Run `/diagram <path>` or ask Claude to draw something.' }],
  commands: [
    {
      name: 'diagram',
      description: 'Draw a box-and-arrow diagram of a file or a topic',
      argumentHint: '[path | topic]',
      run: async (kit, args) => {
        const target = args.trim()
        if (!target) {
          await kit.open(PANE, 'Diagram')
          return 'Diagram pane opened.'
        }
        const isFile = /^[^\s]+\.[A-Za-z0-9]+$/.test(target) || /^[^\s]*\/[^\s]+$/.test(target)
        if (!isFile) {
          kit.submit(
            `Draw a diagram of "${target}" in this codebase. Investigate as needed, then call ${toolName('diagram')} with nodes and edges. Reply in chat with one line.`,
          )
          return `Asked Claude to diagram "${target}".`
        }
        const source = sliceLines(await kit.read(target), undefined, undefined, 40_000)
        const reply = await kit.ask(`Diagram the structure of ${target}: its main functions/classes/modules and how they call or depend on each other.\n\n<code>\n${source}\n</code>`, {
          system: SCHEMA_HINT,
          maxTokens: 2000,
        })
        const d = parseDiagramJson(reply)
        if (!d) return `Could not read a diagram from the model reply:\n${reply.slice(0, 500)}`
        const placed = await publish(kit, d, d.title ?? target)
        return placed ? `Diagram of ${target} is ready.` : toAscii(d)
      },
    },
  ],
  tools: [
    {
      name: 'diagram',
      description:
        "Draw a box-and-arrow diagram in the user's Diagram pane (rendered as ASCII plus Mermaid). Use for architecture, call graphs, data flow and dependencies. Returns the ASCII drawing.",
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          node: { type: 'string', description: 'Mind-map node id this diagram belongs to (attaches it)' },
          nodes: {
            type: 'array',
            items: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' } }, required: ['id'] },
          },
          edges: {
            type: 'array',
            items: {
              type: 'object',
              properties: { from: { type: 'string' }, to: { type: 'string' }, label: { type: 'string' } },
              required: ['from', 'to'],
            },
          },
        },
        required: ['nodes', 'edges'],
      },
      run: async (kit, input) => {
        const d = normalize(input as unknown as Diagram)
        if (!d.nodes.length) throw new Error('no nodes given')
        const title = typeof input.title === 'string' ? input.title : 'Diagram'
        await publish(kit, d, title, input.node)
        return toAscii({ ...d, title })
      },
    },
  ],
})
