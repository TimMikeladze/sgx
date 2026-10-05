// How the mod reaches sgx: the `sgx ui` server for the project, found through `.sgx/ui.json`
// (written by the server, removed when it stops). Everything goes over loopback HTTP with curl,
// because the mod runs inside Claude Code's engine and only has process.run to reach the outside.
// Pure helpers here; the feature passes in `exec`.

export type Exec = (argv: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>

export type UiInfo = { url: string; pid: number; root: string }

/** Where the server records itself. */
export const uiFile = (project: string) => `${project}/.sgx/ui.json`

export function parseUiInfo(text: string | undefined): UiInfo | undefined {
  if (!text) return undefined
  try {
    const v = JSON.parse(text) as Partial<UiInfo>
    return typeof v.url === 'string' && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(v.url) ? { url: v.url, pid: Number(v.pid) || 0, root: String(v.root ?? '') } : undefined
  } catch {
    return undefined
  }
}

/** GET or POST JSON; undefined when the server is not answering. */
export async function call<T = unknown>(exec: Exec, url: string, path: string, body?: unknown): Promise<T | undefined> {
  const argv = ['curl', '-s', '--max-time', '5', '-H', 'content-type: application/json']
  if (body !== undefined) argv.push('-X', 'POST', '--data-binary', JSON.stringify(body))
  argv.push(`${url}/api/${path}`)
  const r = await exec(argv)
  if (r.exitCode !== 0 || !r.stdout.trim()) return undefined
  try {
    return JSON.parse(r.stdout) as T
  } catch {
    return undefined
  }
}

/**
 * The sgx command to start the server with: the one `sgx init --claude` wrote into `.mcp.json`
 * (its `mcp` argument swapped for `ui`), else `sgx` on PATH.
 */
export function sgxCommand(mcpJson: string | undefined): string[] {
  try {
    const server = (JSON.parse(mcpJson ?? '{}') as { mcpServers?: Record<string, { command?: string; args?: string[] }> }).mcpServers?.sgx
    if (server?.command) {
      const args = (server.args ?? []).filter(a => a !== 'mcp')
      return [server.command, ...args]
    }
  } catch {
    // fall through
  }
  return ['sgx']
}
