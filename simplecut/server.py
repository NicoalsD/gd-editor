"""Local HTTP backend for SimpleCut (stdlib only, binds to 127.0.0.1)."""

from __future__ import annotations

import json
import mimetypes
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

from . import export, fonts
from .media import MediaStore

WEB = os.path.join(os.path.dirname(__file__), "web")
DATA = os.path.join(os.environ.get("XDG_DATA_HOME",
                                   os.path.expanduser("~/.local/share")), "simplecut")
os.makedirs(DATA, exist_ok=True)

STORE = MediaStore()
FONTS = fonts.available_fonts()
FONT_MAP = {f["id"]: f["path"] for f in FONTS}
ENCODERS: dict = {}
JOBS: dict[str, dict] = {}
LAST_PING = [0.0]  # last heartbeat from an open editor tab

VIDEO_FILTER = ("Videos y audio | *.mkv *.mp4 *.mov *.webm *.avi *.m4v *.ts *.flv "
                "*.mp3 *.wav *.m4a *.aac *.ogg *.opus *.flac "
                "*.MKV *.MP4 *.MOV *.WEBM *.MP3 *.WAV")


def videos_dir() -> str:
    try:
        d = subprocess.run(["xdg-user-dir", "VIDEOS"], capture_output=True,
                           text=True, timeout=5).stdout.strip()
        if d and os.path.isdir(d):
            return d
    except Exception:
        pass
    return os.path.expanduser("~")


def zenity(args: list[str]) -> list[str]:
    if not shutil.which("zenity"):
        raise RuntimeError("Instala zenity para usar los diálogos de archivos")
    r = subprocess.run(["zenity", *args], capture_output=True, text=True)
    if r.returncode != 0:
        return []
    return [p for p in r.stdout.strip().split("\n") if p]


# ------------------------------------------------------------- export jobs --

def run_export(job_id: str, project: dict, preset: str, out: str,
               target_mb, separate: bool):
    job = JOBS[job_id]
    workdir = tempfile.mkdtemp(prefix="simplecut-export-")
    tmp_out = out + ".part.mp4"
    try:
        args, total, info = export.build_command(
            project, preset, ENCODERS, tmp_out, workdir, FONT_MAP,
            target_mb=target_mb, separate_audio=separate)
        job.update(info=info, total=total)
        proc = subprocess.Popen(args, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True)
        job["proc"] = proc
        err_lines: list[str] = []

        def read_err():
            for line in proc.stderr:
                err_lines.append(line)
                del err_lines[:-40]
        threading.Thread(target=read_err, daemon=True).start()
        for line in proc.stdout:
            if line.startswith("out_time_us="):
                try:
                    job["progress"] = min(0.999, int(line.split("=")[1]) / 1e6 / total)
                except ValueError:
                    pass
        code = proc.wait()
        if job.get("cancelled"):
            job.update(state="cancelled")
        elif code != 0:
            job.update(state="error", error="".join(err_lines[-15:]))
        else:
            os.replace(tmp_out, out)
            job.update(state="done", progress=1.0, size=os.path.getsize(out))
    except Exception as e:  # noqa: BLE001
        job.update(state="error", error=str(e))
    finally:
        job.pop("proc", None)
        if os.path.exists(tmp_out):
            os.remove(tmp_out)
        shutil.rmtree(workdir, ignore_errors=True)


# ----------------------------------------------------------------- handler --

class Handler(BaseHTTPRequestHandler):
    server_version = "SimpleCut"

    def log_message(self, fmt, *args):  # quiet
        pass

    # --- helpers
    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _err(self, msg, code=400):
        self._json({"error": msg}, code)

    def _host_ok(self) -> bool:
        host = (self.headers.get("Host") or "").split(":")[0]
        return host in ("127.0.0.1", "localhost")

    def _send_file(self, path: str, ctype: str | None = None):
        if not os.path.isfile(path):
            return self._err("no encontrado", 404)
        size = os.path.getsize(path)
        ctype = ctype or mimetypes.guess_type(path)[0] or "application/octet-stream"
        rng = self.headers.get("Range")
        start, end = 0, size - 1
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)", rng)
            if m:
                if m.group(1):
                    start = int(m.group(1))
                    if m.group(2):
                        end = min(int(m.group(2)), size - 1)
                elif m.group(2):
                    start = max(0, size - int(m.group(2)))
            if start >= size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        else:
            self.send_response(200)
        length = end - start + 1
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-cache" if path.startswith(WEB) else "max-age=86400")
        self.end_headers()
        try:
            with open(path, "rb") as f:
                f.seek(start)
                left = length
                while left > 0:
                    chunk = f.read(min(256 * 1024, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    # --- GET
    def do_GET(self):
        if not self._host_ok():
            return self._err("host", 403)
        path = unquote(urlparse(self.path).path)
        if path == "/":
            return self._send_file(os.path.join(WEB, "index.html"), "text/html; charset=utf-8")
        if path.startswith("/static/"):
            p = os.path.normpath(os.path.join(WEB, path[len("/static/"):]))
            if not p.startswith(WEB):
                return self._err("no", 403)
            return self._send_file(p)
        m = re.fullmatch(r"/cache/([0-9a-f]{16})/(proxy\.webm|thumb\.jpg|a\d+\.webm|a\d+\.peaks)", path)
        if m:
            ctype = {"webm": "video/webm" if m.group(2) == "proxy.webm" else "audio/webm",
                     "jpg": "image/jpeg", "peaks": "application/octet-stream"}[m.group(2).rsplit(".", 1)[1]]
            return self._send_file(os.path.join(STORE.folder(m.group(1)), m.group(2)), ctype)
        m = re.fullmatch(r"/src/([0-9a-f]{16})", path)
        if m:
            # Original file for direct preview; only ids registered by an
            # import, never arbitrary paths.
            info = STORE.get(m.group(1))
            if not info or not info["hasVideo"]:
                return self._err("no existe", 404)
            ext = os.path.splitext(info["path"])[1].lower()
            ctype = "video/webm" if ext in (".mkv", ".webm") else "video/mp4"
            return self._send_file(info["path"], ctype)
        m = re.fullmatch(r"/font/(\w+)", path)
        if m and m.group(1) in FONT_MAP:
            return self._send_file(FONT_MAP[m.group(1)], "font/otf")
        if path == "/api/ping":
            LAST_PING[0] = time.time()
            return self._json({"ok": True})
        if path == "/api/state":
            return self._json({
                "encoders": ENCODERS, "fonts": [{"id": f["id"], "name": f["name"]} for f in FONTS],
                "presets": {k: {kk: vv for kk, vv in v.items()} for k, v in export.PRESETS.items()},
                "videosDir": videos_dir(),
            })
        m = re.fullmatch(r"/api/media/([0-9a-f]{16})", path)
        if m:
            info = STORE.get(m.group(1))
            return self._json(info) if info else self._err("no existe", 404)
        m = re.fullmatch(r"/api/export/([0-9a-f]+)", path)
        if m and m.group(1) in JOBS:
            j = {k: v for k, v in JOBS[m.group(1)].items() if k != "proc"}
            return self._json(j)
        if path == "/api/autosave":
            p = os.path.join(DATA, "autosave.json")
            if os.path.exists(p):
                return self._send_file(p, "application/json")
            return self._json(None)
        return self._err("no encontrado", 404)

    # --- POST
    def do_POST(self):
        # Custom header => browsers must preflight cross-origin requests, which
        # we never approve, so other websites can't drive this API.
        if not self._host_ok() or self.headers.get("X-SimpleCut") != "1":
            return self._err("prohibido", 403)
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except json.JSONDecodeError:
            return self._err("json inválido")
        path = urlparse(self.path).path
        try:
            return self._route_post(path, body)
        except Exception as e:  # noqa: BLE001
            return self._err(str(e), 500)

    def _route_post(self, path, body):
        if path == "/api/pick":
            kind = body.get("kind")
            if kind == "media":
                paths = zenity(["--file-selection", "--multiple", "--separator=\n",
                                "--title=Importar videos o audio",
                                f"--filename={videos_dir()}/", f"--file-filter={VIDEO_FILTER}",
                                "--file-filter=Todos | *"])
            elif kind == "export":
                paths = zenity(["--file-selection", "--save", "--confirm-overwrite",
                                "--title=Guardar video como",
                                f"--filename={body.get('suggest') or videos_dir() + '/video.mp4'}",
                                "--file-filter=MP4 | *.mp4"])
                paths = [p if p.lower().endswith(".mp4") else p + ".mp4" for p in paths]
            elif kind == "project_save":
                paths = zenity(["--file-selection", "--save", "--confirm-overwrite",
                                "--title=Guardar proyecto",
                                f"--filename={videos_dir()}/{body.get('name') or 'proyecto'}.scut",
                                "--file-filter=Proyecto SimpleCut | *.scut"])
                paths = [p if p.endswith(".scut") else p + ".scut" for p in paths]
            elif kind == "project_open":
                paths = zenity(["--file-selection", "--title=Abrir proyecto",
                                f"--filename={videos_dir()}/",
                                "--file-filter=Proyecto SimpleCut | *.scut"])
            else:
                return self._err("tipo desconocido")
            return self._json({"paths": paths})

        if path == "/api/import":
            out, errors = [], []
            for p in body.get("paths", []):
                try:
                    out.append(STORE.import_file(p))
                except Exception as e:  # noqa: BLE001
                    errors.append({"path": p, "error": str(e)})
            return self._json({"media": out, "errors": errors})

        if path == "/api/export":
            if not ENCODERS.get("video"):
                return self._err("No hay ningún codificador H.264 disponible en ffmpeg")
            out = os.path.abspath(os.path.expanduser(body["out"]))
            os.makedirs(os.path.dirname(out), exist_ok=True)
            job_id = uuid.uuid4().hex[:12]
            JOBS[job_id] = {"id": job_id, "state": "running", "progress": 0.0,
                            "out": out, "started": time.time()}
            threading.Thread(target=run_export, daemon=True, args=(
                job_id, body["project"], body["preset"], out,
                body.get("targetMb"), bool(body.get("separateAudio")))).start()
            return self._json({"id": job_id})

        m = re.fullmatch(r"/api/media/([0-9a-f]{16})/proxy", path)
        if m:
            info = STORE.request_proxy(m.group(1))
            return self._json(info) if info else self._err("no existe", 404)

        m = re.fullmatch(r"/api/export/([0-9a-f]+)/cancel", path)
        if m and m.group(1) in JOBS:
            job = JOBS[m.group(1)]
            job["cancelled"] = True
            proc = job.get("proc")
            if proc:
                proc.terminate()
            return self._json({"ok": True})

        if path == "/api/autosave":
            p = os.path.join(DATA, "autosave.json")
            with open(p + ".tmp", "w") as f:
                json.dump(body, f)
            os.replace(p + ".tmp", p)
            return self._json({"ok": True})

        if path == "/api/project/save":
            p = os.path.abspath(os.path.expanduser(body["path"]))
            with open(p, "w", encoding="utf-8") as f:
                json.dump(body["project"], f, ensure_ascii=False, indent=1)
            return self._json({"ok": True})

        if path == "/api/project/load":
            with open(body["path"], encoding="utf-8") as f:
                return self._json(json.load(f))

        if path == "/api/reveal":
            target = body.get("path", "")
            folder = os.path.dirname(target) if os.path.isfile(target) else target
            subprocess.Popen(["xdg-open", folder], stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
            return self._json({"ok": True})

        return self._err("no encontrado", 404)


def start(port: int = 0) -> ThreadingHTTPServer:
    ENCODERS.update(export.probe_encoders())
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv
