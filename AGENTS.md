# AGENTS.md

Notes for coding agents working on SimpleCut, a local video editor for
Geometry Dash clips. Windows 11 is the main target; Linux still works. The
backend is a small Python server that drives ffmpeg. The editor is a web page
the server serves to the default browser.

## Quick facts

- **No build step, stdlib-only backend.** Python 3.11+ stdlib only. The
  frontend is vanilla JS/CSS/HTML served as-is. The one vendored library is
  GSAP 3.13 (`simplecut/web/vendor/gsap.min.js`, loaded before `app.js`).
  Don't add npm, bundlers or pip packages without asking.
- **UI text is in Spanish; code, comments and commit messages are in English.**
- External tools: `ffmpeg`/`ffprobe` (required; `winget install Gyan.FFmpeg`).
  Everything OS-specific lives in `simplecut/osutil.py`: Windows uses
  PowerShell/WinForms dialogs, Explorer and the Recycle Bin (SHFileOperation);
  Linux uses `zenity`, `xdg-open`, `xdg-user-dir`, `gio trash`.
- On Windows always decode subprocess output as UTF-8 (`encoding="utf-8"`);
  the default cp1252 garbles track names. Paths in filter graphs go through
  `export._esc_path` (forward slashes, escaped drive colon).

## Layout

```
SimpleCut.cmd          Windows launcher;  run.sh / simplecut.desktop on Linux
simplecut/app.py       starts the server on 127.0.0.1:8765 ($SIMPLECUT_PORT),
                       opens the browser, exits ~8 s after the last tab says
                       goodbye (or 150 s after its last heartbeat), never
                       during an export; under pythonw logs to
                       %LOCALAPPDATA%/simplecut/simplecut.log
tools/install-shortcut.ps1  Desktop + Start menu shortcut (pyw, no console)
tools/make_icon.py     draws assets/simplecut.ico and web/favicon.png
simplecut/osutil.py    folders, ffmpeg lookup, dialogs, reveal, trash
simplecut/server.py    HTTP routes, project folders, GD library, export jobs
simplecut/media.py     probe + per-file cache (audio tracks, peaks, thumb, proxy)
simplecut/export.py    builds the ffmpeg command for each export preset
simplecut/fonts.py     system fonts available to text overlays
simplecut/web/         index.html, app.js (all UI logic), app.css, vendor/gsap
tests/test_export.py   headless end-to-end export check
```

## Run

```powershell
py -3 -m simplecut.app                                  # real instance
$env:SIMPLECUT_PORT="8799"; $env:SIMPLECUT_PROJECTS="<scratch dir>"; py -3 -m simplecut.app --no-open
```

The server keeps Python routes in memory, but static files are read from
disk on every request. After changing a `.py` file, restart the server.
To test without touching the user's projects, point `SIMPLECUT_PROJECTS` at
a scratch directory (the GD library is only read, never written, except
thumbnails in the cache).

## Data on disk

| Path | Content |
|---|---|
| `Videos/GD/02_Proyectos/<kebab-name>/proyecto.json` | `{id, project, path, updated}`; `id` is 12 hex chars and stable |
| `Videos/GD/02_Proyectos/<kebab-name>/exports/` | default export target for that project |
| `%LOCALAPPDATA%/simplecut/cache/media/<mediaId>/` | `a{N}.webm` (Opus per audio track), `a{N}.peaks`, `thumb.jpg`, optional `proxy.webm` |
| `%LOCALAPPDATA%/simplecut/cache/clipthumbs/` | hub thumbnails of library clips |
| `*.scut` (user chosen) | plain project JSON, optional link stored in `path` |

The project folder follows the project name: `write_project` renames it when
the name changes (falls back to the old name if Windows has it locked).
Deleting a project moves its folder to the Recycle Bin. `mediaId` hashes the
real path, size and mtime. Projects store media paths and re-import them.

## Backend rules

- Bind to `127.0.0.1` only. Every GET checks the `Host` header. Every POST
  also requires `X-SimpleCut: 1`, which blocks other websites from driving
  the API.
- Never serve arbitrary paths. Media is served by registered id, project ids
  must match `PID_RE`, and `/api/clipthumb` only accepts video files under
  the GD root. Validate any new route the same way.
- Long work (proxies, exports) runs in daemon threads. Progress is polled.
- Every tab pings `/api/ping?tab=<id>` and POSTs `/api/bye` on `pagehide`;
  `server.TABS` tracks them and `app.py` quits when none are left.
- `osutil.hide_child_consoles()` gives every child process
  `CREATE_NO_WINDOW` on Windows, so ffmpeg never flashes a console under
  pythonw. Don't spawn processes before it runs.

## Frontend architecture (`app.js`)

- `S.p` is the project model: `main` (magnetic video track), `audio`
  (free-placed clips on lanes), `texts`, `media`. Call `commit()` before a
  mutation (undo) and `changed()` after it (render + autosave).
- `S.pid` is the open library project (`null` means the hub is showing) and
  `S.folder` its folder. When switching projects, go through
  `openLibraryProject` / `showHub`. They flush the save and call
  `resetClientState()`.
- Icons: Lucide symbols in `web/vendor/icons.svg` (rebuild by adding names to the sprite), rendered with `ic(name)`; never emoji or Unicode glyphs.
- Theme: every accent is derived from the CSS variable `--hue`; a GSAP tween
  rotates it (written only when the integer changes). New colours should be
  `hsl(calc(var(--hue) + offset) …)` rather than fixed hex values.
- Motion: use the global `G` (gsap or `null`) and guard every call with
  `if (G)`. Reduced motion speeds the global timeline up so tweens jump to
  their end state. Use `clearProps` on entrance tweens so CSS stays in charge.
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
  `renderTexts`) free of DOM rebuilds, allocation-heavy work and tweens.

## Checks before committing

```powershell
node --check simplecut/web/app.js
py -3 -c "import ast; ast.parse(open('simplecut/server.py', encoding='utf-8').read())"
py -3 tests/test_export.py <folder with horiz.mkv vert.mp4 music.mp3>   # when touching export/media
```

UI changes can't be fully verified headlessly. Say what was and wasn't
exercised in a real browser.

## Git

- Remote: `https://github.com/NicoalsD/gd-editor` (branch `main`); use the
  `NicoalsD` gh account.
- Small, descriptive commits: one concern per commit, an imperative subject
  under ~60 chars, and a body explaining *why*.
- Don't commit `__pycache__/` or `.impeccable/hook.cache.json`.
