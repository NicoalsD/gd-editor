# AGENTS.md

Notes for coding agents working on SimpleCut, a local video editor for
Linux. The backend is a small Python server that drives ffmpeg. The editor
is a web page the server serves to the default browser.

## Quick facts

- **No dependencies, no build step.** The backend uses the Python stdlib only
  (3.11+). The frontend is vanilla JS/CSS/HTML served as-is. Don't add
  npm, bundlers or pip packages without asking.
- **UI text is in Spanish; code, comments and commit messages are in English.**
- External tools: `ffmpeg`/`ffprobe` (required), `zenity` (file dialogs),
  `xdg-open`, `xdg-user-dir`.

## Layout

```
run.sh                 launcher (used by simplecut.desktop)
simplecut/app.py       starts the server on 127.0.0.1:8765 ($SIMPLECUT_PORT),
                       opens the browser, exits ~150 s after the last tab's
                       heartbeat (never during an export)
simplecut/server.py    HTTP routes, project library, export jobs
simplecut/media.py     probe + per-file cache (audio tracks, peaks, thumb, proxy)
simplecut/export.py    builds the ffmpeg command for each export preset
simplecut/fonts.py     system fonts available to text overlays
simplecut/web/         index.html, app.js (all UI logic), app.css
tests/test_export.py   headless end-to-end export check
```

## Run

```bash
./run.sh                                   # real instance, opens the browser
SIMPLECUT_PORT=8799 python3 -m simplecut.app --no-open   # spare port for testing
```

The server keeps Python routes in memory, but static files are read from
disk on every request. After changing `server.py`, restart the server.
Otherwise the new `app.js` talks to old routes. To test without touching
the user's projects, point `XDG_DATA_HOME` at a scratch directory.

## Data on disk

| Path | Content |
|---|---|
| `~/.local/share/simplecut/projects/<id>.json` | `{project, path, updated, id}`; `id` is 12 hex chars |
| `~/.cache/simplecut/media/<mediaId>/` | `a{N}.webm` (one Opus file per audio track), `a{N}.peaks`, `thumb.jpg`, optional `proxy.webm` |
| `*.scut` (user chosen) | plain project JSON, optional link stored in `path` |

`mediaId` hashes the real path, size and mtime. Projects store the media
paths and re-import them when opened.

## Backend rules

- Bind to `127.0.0.1` only. Every GET checks the `Host` header. Every POST
  also requires `X-SimpleCut: 1`, which blocks other websites from driving
  the API.
- Never serve arbitrary paths. Media is served by registered id, and project
  ids must match `PID_RE`. Validate any new route the same way.
- Long work (proxies, exports) runs in daemon threads. Progress is polled.

## Frontend architecture (`app.js`)

- `S.p` is the project model: `main` (magnetic video track), `audio`
  (free-placed clips on lanes), `texts`, `media`. Call `commit()` before a
  mutation (undo) and `changed()` after it (render + autosave).
- `S.pid` is the open library project (`null` means the hub is showing).
  When switching projects, go through `openLibraryProject` / `showHub`. They
  flush the save and call `resetClientState()`.
- Preview playback:
  - The master clock is `performance.now()` (`S.clock`).
  - Video plays muted from the original file when the browser can decode
    it, otherwise from the VP8 proxy.
  - Audio comes from one `<audio>` per track, routed through Web Audio.
  - `play()` pre-rolls: it seeks everything and waits until it can play.
  - `nudge()` fixes drift with `playbackRate`.
  - `audioLatency()` compensates for output latency.
  - Don't reintroduce hard seeks for small drift: they stall the element
    and cause audible lag.
- Keep per-frame code (`tick` → `renderPreview` → `syncAudio`,
  `renderTexts`) free of DOM rebuilds and allocation-heavy work.

## Checks before committing

```bash
node --check simplecut/web/app.js
python3 -c "import ast; ast.parse(open('simplecut/server.py').read())"
python3 tests/test_export.py <folder with horiz.mkv vert.mp4 music.mp3>   # when touching export/media
```

UI changes can't be fully verified headlessly. Say what was and wasn't
exercised in a real browser.

## Git

- Remote: `https://github.com/NicoalsD/gd-editor` (branch `main`); use the
  `NicoalsD` gh account.
- Small, descriptive commits: one concern per commit, an imperative subject
  under ~60 chars, and a body explaining *why*.
- Don't commit `__pycache__/` or `.impeccable/hook.cache.json`.
