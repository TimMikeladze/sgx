# `/runs`: the harness dashboard in `sgx ui`

A live view of `sgx build` runs, modeled on jev-ship's `raco ship watch`: the plan board, each
worker's stream, the inbox, the log, the commits, and the app being built — in the UI sgx already
serves, so a run started from the CLI shows up without starting anything else.

## Decisions

- **Disk is the contract.** The UI reads only `.sgx/harness/<run>/` — `state.json`, `log.jsonl`,
  `inbox.jsonl`, `live/*.jsonl`, `shots/`. The CLI and the UI never talk; a run started in a terminal
  appears because its files change. No new database tables.
- **One SSE stream.** A poller (1 s, `stat` only, runs only while an SSE client is connected) watches
  the mtimes and sizes of those files for every served repository and emits
  `{type: "run", repo, runId, what}` on the existing `/api/events`. The client invalidates only
  `["runs", …]` queries on a `run` event; epoch events keep their meaning. Polling over `fs.watch`:
  recursive watch is unreliable across platforms and the directory may not exist yet.
- **Live stream contract** (`live/<task>-<attempt>.jsonl`, one JSON object per line):
  `{t: epochMs, kind, text?, tool?, args?, data?}`. `kind` ∈ `attempt` (start), `stage` (a stage
  ended: text = stage, data = {status, ms, reason}), `event` (anything the engine logged for the
  task), `work` (worker started: text = brief head), `result` (worker answered: text = summary,
  data = {changed, provider, model, status}), `tool` (a file the worker changed, `tool: "edit"`),
  `check` (one check outcome), `end` (attempt verdict). The worker is a jev provider call with no
  token stream, so "live" is at stage/event granularity; a provider that streams later only has to
  write more lines of the same shape. Writing is best effort and never fails a task.
- **The engine writes, not a new hook.** `runTask` tees its `ctx.log` and its stage outcomes into the
  live file when it has a `runId`. `runBuild` also writes `state.json` when a task *starts* (status
  `running`), so the board moves before the task ends. Both are additive.
- **Validation.** Run ids and stream names must match `^[\w.-]+$`; commit shas `^[0-9a-f]{4,40}$`.
  Anything else is a 400. Paths are always joined under the run directory.
- **Commits.** Run commits live on `sgx/run-*` branches the index may not have mined, so the run
  API shows a commit with `git show --stat --patch` (patch capped at 400 KB) rather than
  `/api/git/commit/:sha`; the drawer reuses the git page's table look.
- **Preview.** `preview` in `.sgx/harness.json`: `{url?, command?, port?, dir?}`. Resolution: `url`;
  else `port` → `http://127.0.0.1:<port>`; else `command` → started once on request
  (`POST /api/runs/:id/preview/start`), its stdout scanned for the first `http://localhost:N` /
  `127.0.0.1:N`, killed when the server stops; else a static dir (`dir`, or `dist`/`build`/`out`
  containing `index.html`) served at `/preview/<repo>/`. Nothing found → the panel says how to set it.
- **Screenshots.** `src/harness/capture.ts` ports jev-taste's `capture.mjs` (playwright-core driving
  the system Chrome, no browser download). `playwright-core` is imported dynamically and is not a
  dependency: absent, capture returns `{skipped: "playwright-core is not installed"}`. Used two ways:
  a `shots` check kind (`{"kind": "shots", "url": "…", "optional": true}`) that fails on console
  errors, and `POST /api/runs/:id/shots` from the panel. Output: `shots/<ts>-<viewport>.png` +
  `shots/index.jsonl` (`{t, url, viewport, file, consoleErrors, ok, error?}`).
- **Calls timeline.** `GET /api/runs/:id/calls` merges telemetry trace rows inside the run's time
  window with every live-stream event, sorted by time. A telemetry call is attributed to a task when
  it falls inside that task's attempt span (first to last live event). Filter by `?task=`.

## API

| Route | Returns |
| --- | --- |
| `GET /api/runs` | `{runs: RunSummary[]}` newest first; includes log-only runs with no state yet |
| `GET /api/runs/:id` | `{summary, state, log (tail, ?log=N), inbox, streams, shots, preview}` |
| `GET /api/runs/:id/live/:stream` | `{stream, events}` (`?limit=`, last N) |
| `GET /api/runs/:id/calls` | `{calls: CallRow[]}` (`?task=`) |
| `GET /api/runs/:id/commit/:sha` | `{sha, stat, patch, truncated}` |
| `POST /api/runs/:id/inbox` | `{id, answer}` → the answered entry; 404 unknown id, 409 not open |
| `POST /api/runs/:id/preview/start` | the resolved preview |
| `POST /api/runs/:id/shots` | `{shots}` or `{skipped}` |
| `GET /api/runs/:id/shots/:file` | the PNG |
| `GET /preview/<repo>/*` | the static build dir |

## Pieces

- `src/harness/live.ts` — paths, `appendLive`, `readLive`, `listStreams`.
- `src/harness/capture.ts` + `capture.mjs` — screenshots; `shots` check in `checks.ts`/`config.ts`.
- `src/ui/runs.ts` — summaries, detail, answer, commit, calls, preview resolution, the poller.
- `src/ui/server.ts` — routes, `/preview/*`, `run` SSE events.
- `src/ui/web/pages/runs.tsx` — `/runs` list and `/runs/$id`: board, task drawer, commit drawer,
  stream timeline with picker, inbox form, log tail, preview (phone/desktop, reload, shots), calls.
