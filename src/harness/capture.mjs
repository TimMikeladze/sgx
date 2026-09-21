// Screenshots and console errors for `sgx build` (docs/ui-runs.md), ported from jev-taste's capture.mjs.
//
// Reads one JSON request on stdin and writes one JSON response on stdout:
//
//   request  {playwright: "<resolved path to playwright-core>", timeoutMs,
//             pages: [{id, url, screenshot, viewport: [w, h], fullPage}]}
//   response {results: [{id, ok, error?, screenshot?, title?, consoleErrors}]}
//
// It drives the Chrome installed on the machine: playwright-core downloads no browser. It runs under
// node, and imports playwright-core by the path sgx resolved, so it works from any directory.

const readStdin = async () => {
  let data = ""
  for await (const chunk of process.stdin) data += chunk
  return JSON.parse(data)
}

const main = async () => {
  const req = await readStdin()
  const { chromium } = await import(req.playwright)
  const timeout = req.timeoutMs ?? 30000
  const browser = await chromium.launch({ channel: "chrome", headless: true })
  const results = []
  try {
    for (const page of req.pages) {
      const [w, h] = page.viewport ?? [1440, 900]
      const context = await browser.newContext({ viewport: { width: w, height: h } })
      const tab = await context.newPage()
      const consoleErrors = []
      // "Failed to load resource" doesn't name the resource; its location does
      tab.on("console", (m) => {
        if (m.type() !== "error") return
        const url = m.location()?.url
        const text = m.text().startsWith("Failed to load resource") && url ? `${m.text()}: ${url}` : m.text()
        consoleErrors.push(text.slice(0, 400))
      })
      tab.on("pageerror", (e) => consoleErrors.push(String(e?.message ?? e).slice(0, 300)))
      try {
        try {
          await tab.goto(page.url, { waitUntil: "networkidle", timeout })
        } catch {
          await tab.goto(page.url, { waitUntil: "load", timeout }) // pages that never go idle
        }
        await tab.waitForTimeout(page.settleMs ?? 300) // let fonts and transitions land
        if (page.screenshot) await tab.screenshot({ path: page.screenshot, fullPage: page.fullPage ?? true })
        results.push({ id: page.id, ok: true, screenshot: page.screenshot ?? null, title: await tab.title(), consoleErrors })
      } catch (e) {
        results.push({ id: page.id, ok: false, error: String(e?.message ?? e).split("\n")[0], consoleErrors })
      } finally {
        await context.close()
      }
    }
  } finally {
    await browser.close()
  }
  process.stdout.write(JSON.stringify({ results }))
}

main().catch((e) => {
  process.stdout.write(JSON.stringify({ error: String(e?.message ?? e) }))
  process.exit(1)
})
