// The mod's type contract: every $.state value it owns.

/** What a pane shows: a title and markdown body. */
export type View = { title: string; markdown: string; updatedAt: number }

declare module 'claude-code' {
  interface PluginState {
    'sgx-companion': { views: Record<string, View> }
  }
}
