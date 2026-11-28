"""SimpleCut launcher: starts the local backend and opens the editor in the
default web browser.

The server listens on a fixed port (8765, or $SIMPLECUT_PORT) so the address
can be bookmarked. Launching again while it's running just opens a new tab.
The server shuts itself down a while after the last editor tab is closed
(the page sends a heartbeat), unless an export is still running.
"""

import json
import os
import sys
import time
import urllib.request
import webbrowser

from . import osutil

osutil.ensure_ffmpeg_on_path()  # before server import probes encoders/fonts

from . import server  # noqa: E402

PORT = int(os.environ.get("SIMPLECUT_PORT", "8765"))
# Seconds without any open tab before the server quits. Browsers throttle
# timers in background tabs to ~1/min, so keep this well above 60 s.
IDLE_EXIT = 150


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
    if "--no-open" not in sys.argv:
        webbrowser.open(url)
    try:
        while True:
            time.sleep(5)
            busy = any(j.get("state") == "running" for j in server.JOBS.values())
            last = server.LAST_PING[0]
            if last and not busy and time.time() - last > IDLE_EXIT:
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
