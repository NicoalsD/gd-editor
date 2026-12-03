"""SimpleCut launcher: starts the local backend and opens the editor in the
default web browser.

The server listens on a fixed port (8765, or $SIMPLECUT_PORT) so the address
can be bookmarked. Launching again while it's running just opens a new tab.

Lifetime follows the browser: every editor tab registers itself (heartbeat)
and says goodbye when it closes, so the server quits a few seconds after the
last tab is closed, never during an export. A tab that disappears without a
goodbye (browser crash) times out after IDLE_EXIT seconds.

Started with pythonw / pyw (the desktop shortcut) there is no console: output
goes to %LOCALAPPDATA%/simplecut/simplecut.log and child processes (ffmpeg)
run without flashing console windows.
"""

import json
import os
import sys
import time
import urllib.request
import webbrowser

from . import osutil

if sys.stdout is None or sys.stderr is None:  # pythonw: no console
    _log_dir = os.path.dirname(osutil.cache_dir())
    os.makedirs(_log_dir, exist_ok=True)
    sys.stdout = sys.stderr = open(os.path.join(_log_dir, "simplecut.log"), "w",
                                   encoding="utf-8", buffering=1)

osutil.hide_child_consoles()
osutil.ensure_ffmpeg_on_path()  # before server import probes encoders/fonts

from . import server  # noqa: E402

PORT = int(os.environ.get("SIMPLECUT_PORT", "8765"))
# A tab silent for this long is considered gone. Browsers throttle timers in
# background tabs to ~1/min, so keep this well above 60 s.
IDLE_EXIT = 150
# After the last tab says goodbye, wait this long before quitting, so a
# reload (goodbye, then the new page pings) doesn't kill the server.
GRACE = 8
# If the browser we opened never shows up, give up after this long.
STARTUP_WAIT = 120


def already_running(url: str) -> bool:
    try:
        with urllib.request.urlopen(url + "api/state", timeout=2) as r:
            return "encoders" in json.loads(r.read())
    except Exception:
        return False


def main():
    url = f"http://127.0.0.1:{PORT}/"
    if already_running(url):
        print(f"SimpleCut ya está abierto en {url}", flush=True)
        webbrowser.open(url)
        return
    server.start(PORT)
    print(f"SimpleCut en {url}  (Ctrl+C para cerrar)", flush=True)
    opened = "--no-open" not in sys.argv
    if opened:
        webbrowser.open(url)
    started = time.time()
    seen_tab = False
    empty_since = None
    try:
        while True:
            time.sleep(1)
            busy = any(j.get("state") == "running" for j in server.JOBS.values())
            live = server.live_tabs(IDLE_EXIT)
            seen_tab = seen_tab or live > 0
            if live or busy:
                empty_since = None
                continue
            if not seen_tab:
                # still waiting for the first tab (the browser is opening)
                if opened and time.time() - started > STARTUP_WAIT:
                    print("El navegador no se conectó, cerrando SimpleCut.", flush=True)
                    break
                continue
            empty_since = empty_since or time.time()
            if time.time() - empty_since >= GRACE:
                print("Sin pestañas abiertas, cerrando SimpleCut.", flush=True)
                break
    except KeyboardInterrupt:
        pass
    finally:
        for job in server.JOBS.values():
            proc = job.get("proc")
            if proc:
                job["cancelled"] = True
                proc.terminate()


if __name__ == "__main__":
    main()
