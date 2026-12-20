# Switching projects in the web UI

`sgx ui` served one repository: the one it was started in. Opening another meant a second server on
another port, and nothing in the page said the other one existed.

## What it does

The project name in the top bar is a menu. It lists the repositories sgx has opened on this machine,
newest first, with their paths, and has a field to open another one by path. Picking one reloads the
page on that project, in the same server and on the same port, so the theme and the address stay.

## Pieces

- **Registry.** `~/.config/sgx/projects.json` (`$XDG_CONFIG_HOME/sgx` when set; `SGX_CONFIG_DIR`
  overrides both, for tests) holds `{ root, name, opened }` per repository. `sgx ui`, `sgx init` and
  opening a project in the UI record it. Entries whose directory is gone are skipped when read.
  The menu leaves out repositories under the system temp folders (`/tmp`, `/var/folders`, `$TMPDIR`)
  and linked worktrees (`.git` is a file pointing into `.git/worktrees/`), unless one is the current
  project or open in this server. They stay in the registry, so `?p=` still opens them.
- **Server.** One server holds several projects. Everything that was `serveV2`'s body (graph,
  watcher, relay sync, the API and the event stream) becomes a project context, opened on first use
  and kept open until the server stops. The project a request is for is `?p=<id>`, an 8-character
  hash of its root; no `p` is the project the server was started in. An unknown id is a 404.
- **API.** `GET /api/projects` returns the registry with ids, and which one the server started in.
  `POST /api/projects` with `{ path }` resolves the path to its git top level (`~` expands),
  records it and returns its id. A path that is not a directory or not in a git repository is a 400.
  `GET /api/folders?path=` lists the subdirectories for a half-typed path (`~/work/` lists that
  folder, `~/work/sg` the ones starting with `sg`, first 100), each marked `repo` when it has a
  `.git`. `POST /api/pick-folder` (JSON only, loopback origin) opens the machine's folder dialog and
  returns `{ path }`, null on cancel: `osascript` on macOS, `zenity` or `kdialog` on Linux. The
  `picker` flag on `GET /api/projects` says whether there is one; elsewhere it is a 501.
- **Path field.** Typing shows the matching folders below it. Arrows move, Tab completes, Enter or
  a click opens a repository and enters any other folder. "Choose a folder…" opens the dialog and
  opens what was picked.
- **Client.** The page reads `p` from `location.search` once; every `/api` URL and the
  `EventSource` carry it. Switching is `location.assign("/?p=<id>#/")`, a full reload, so no query
  from the old project survives in the cache.

## Limits

- A project opened for the first time is indexed before its first page answers, as `sgx ui` does on
  start. On dux that is about 5 s.
- Every project opened stays open (graph, watcher, relay) until the server stops.
- The registry only lists what sgx opened on this machine. There is no scan of the disk.
