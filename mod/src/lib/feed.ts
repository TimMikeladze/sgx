// The live feed the browser companion shows: what Claude read, explained, drew or mapped.
// Pure: callers read and write the JSON file.

export type FeedEvent = {
  id: string
  at: number
  kind: 'activity' | 'explain' | 'diagram' | 'map' | 'prompt' | 'answer' | 'you' | 'side' | 'branch'
  title: string
  /** The turn the event happened in, so the page can group the timeline by turn. */
  turnId?: string
  /** Markdown (explain), ASCII (diagram fallback) or a short detail line. */
  body?: string
  /** Mermaid source for diagrams. */
  mermaid?: string
  /** File the event is about (activity). */
  file?: string
  /** Map node the event is about. */
  nodeId?: string
}

export const FEED_LIMIT = 200

export function appendEvent(feed: FeedEvent[], event: Omit<FeedEvent, 'id'>): FeedEvent[] {
  const id = `${event.at.toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  return [...feed, { ...event, id }].slice(-FEED_LIMIT)
}

export function parseFeed(text: string | undefined): FeedEvent[] {
  if (!text) return []
  try {
    const v = JSON.parse(text)
    return Array.isArray(v) ? (v as FeedEvent[]) : []
  } catch {
    return []
  }
}

/** One activity line for a built-in tool call, or undefined for calls not worth showing. */
export function describeToolCall(tool: string, input: Record<string, unknown>): { title: string; file?: string } | undefined {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : undefined)
  switch (tool) {
    case 'Read':
      return s('file_path') ? { title: `Reading ${s('file_path')}`, file: s('file_path') } : undefined
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
      return s('file_path') ? { title: `${tool === 'Write' ? 'Writing' : 'Editing'} ${s('file_path')}`, file: s('file_path') } : undefined
    case 'Grep':
      return s('pattern') ? { title: `Searching for "${s('pattern')}"` } : undefined
    case 'Glob':
      return s('pattern') ? { title: `Listing ${s('pattern')}` } : undefined
    case 'Bash':
      return s('command') ? { title: `Running ${s('command')!.slice(0, 80)}` } : undefined
    default:
      return undefined
  }
}
