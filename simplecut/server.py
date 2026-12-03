"""Local HTTP backend for SimpleCut (stdlib only, binds to 127.0.0.1)."""

from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import unicodedata
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

from . import export, fonts, osutil
from .media import MediaStore

WEB = os.path.join(os.path.dirname(__file__), "web")
PROJECTS = osutil.projects_root()
PROJECT_FILE = "proyecto.json"
EXPORTS = "exports"
PID_RE = r"[0-9a-f]{12}"

STORE = MediaStore()
FONTS = fonts.available_fonts()
FONT_MAP = {f["id"]: f["path"] for f in FONTS}
ENCODERS: dict = {}
JOBS: dict[str, dict] = {}
LAST_PING = [0.0]  # last heartbeat from an open editor tab
LIB_LOCK = threading.Lock()  # project folders are created/renamed under this

# Open editor tabs: id -> last heartbeat. A tab pings every 20 s and says
# goodbye when it closes, so app.py can quit as soon as the last tab is gone
# (a tab that vanishes without a goodbye times out instead).
TABS: dict[str, float] = {}
TABS_LOCK = threading.Lock()
TAB_RE = r"[0-9a-z]{6,16}"


def tab_seen(tab: str):
    with TABS_LOCK:
        TABS[tab] = time.time()


def tab_gone(tab: str):
    with TABS_LOCK:
        TABS.pop(tab, None)


def live_tabs(max_age: float) -> int:
    now = time.time()
    with TABS_LOCK:
        for t in [t for t, seen in TABS.items() if now - seen > max_age]:
            del TABS[t]
        return len(TABS)


# ---------------------------------------------------------- project library --
# Every project is a folder:  PROJECTS/<kebab-name>/proyecto.json  holding
# {"id", "project": {...}, "path": optional linked .scut, "updated": epoch},
# plus PROJECTS/<kebab-name>/exports/ where its videos are exported. The id
# (12 hex chars) is stable; the folder follows the project name.

def slugify(name: str) -> str:
    s = unicodedata.normalize("NFKD", name or "").encode("ascii", "ignore").decode()
    s = re.sub(r"[^a-zA-Z0-9]+", "-", s).strip("-").lower()
    return s[:60].strip("-") or "proyecto"


def _project_dirs():
    """Yield (pid, folder) for every project folder."""
    try:
        names = os.listdir(PROJECTS)
    except FileNotFoundError:
        return
    for name in names:
        folder = os.path.join(PROJECTS, name)
        f = os.path.join(folder, PROJECT_FILE)
        if not os.path.isfile(f):
            continue
        try:
            with open(f, encoding="utf-8") as fh:
                pid = json.load(fh).get("id")
        except (OSError, json.JSONDecodeError):
            continue
        if pid and re.fullmatch(PID_RE, pid):
            yield pid, folder


def project_dir(pid: str) -> str:
    if not re.fullmatch(PID_RE, pid or ""):
        raise ValueError("id de proyecto inválido")
    for p, folder in _project_dirs():
        if p == pid:
            return folder
    raise FileNotFoundError("El proyecto no existe")


def project_file(pid: str) -> str:
    return os.path.join(project_dir(pid), PROJECT_FILE)


def _free_folder(name: str, keep: str | None = None) -> str:
    base = slugify(name)
    cand, n = base, 2
    while True:
        folder = os.path.join(PROJECTS, cand)
        if folder == keep or not os.path.exists(folder):
            return folder
        cand, n = f"{base}-{n}", n + 1


def _write(folder: str, doc: dict) -> dict:
    os.makedirs(os.path.join(folder, EXPORTS), exist_ok=True)
    p = os.path.join(folder, PROJECT_FILE)
    with open(p + ".tmp", "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
    os.replace(p + ".tmp", p)
    return doc


def create_project(doc: dict) -> tuple[str, dict]:
    pid = uuid.uuid4().hex[:12]
    with LIB_LOCK:
        folder = _free_folder((doc.get("project") or {}).get("name") or "proyecto")
        doc = _write(folder, {**doc, "id": pid, "updated": time.time()})
    return pid, doc


def write_project(pid: str, doc: dict) -> dict:
    """Save; if the name changed, the folder is renamed to match (when free)."""
    with LIB_LOCK:
        folder = project_dir(pid)
        want = _free_folder((doc.get("project") or {}).get("name") or "proyecto", keep=folder)
        if want != folder:
            try:
                os.rename(folder, want)
                folder = want
            except OSError:
                pass  # in use (e.g. Explorer open there): keep the old folder name
        return _write(folder, {**doc, "id": pid, "updated": time.time()})


def _exports_info(folder: str) -> tuple[int, int]:
    n = size = 0
    try:
        for e in os.scandir(os.path.join(folder, EXPORTS)):
            if e.is_file() and e.name.lower().endswith(".mp4"):
                n += 1
                size += e.stat().st_size
    except OSError:
        pass
    return n, size


def project_summary(doc: dict, folder: str = "") -> dict:
    proj = doc.get("project") or {}
    main = proj.get("main") or []
    dur = sum(max(0, (c.get("out") or 0) - (c.get("in") or 0)) for c in main)
    for a in proj.get("audio") or []:
        dur = max(dur, (a.get("start") or 0) + max(0, (a.get("out") or 0) - (a.get("in") or 0)))
    for t in proj.get("texts") or []:
        dur = max(dur, (t.get("start") or 0) + (t.get("dur") or 0))
    thumb = next((c.get("mediaId") for c in main
                  if (proj.get("media") or {}).get(c.get("mediaId"), {}).get("hasVideo")), None)
    if thumb and not os.path.exists(os.path.join(STORE.folder(thumb), "thumb.jpg")):
        thumb = None
    exp_n, exp_size = _exports_info(folder) if folder else (0, 0)
    media_size = sum(int(m.get("size") or 0) for m in (proj.get("media") or {}).values())
    return {"id": doc.get("id"), "name": proj.get("name") or "Proyecto sin título",
            "updated": doc.get("updated", 0), "duration": dur, "clips": len(main),
            "texts": len(proj.get("texts") or []),
            "media": len(proj.get("media") or {}), "mediaSize": media_size,
            "ratio": proj.get("ratio", "16:9"), "thumb": thumb, "path": doc.get("path"),
            "folder": folder, "exports": exp_n, "exportsSize": exp_size,
            # source files, so the hub can tell which clips already have a project
            "sources": [m.get("path") for m in (proj.get("media") or {}).values() if m.get("path")]}


def list_projects() -> list[dict]:
    out = []
    for pid, folder in _project_dirs():
        try:
            with open(os.path.join(folder, PROJECT_FILE), encoding="utf-8") as f:
                doc = json.load(f)
            out.append(project_summary(doc, folder))
        except (OSError, json.JSONDecodeError):
            continue
    out.sort(key=lambda d: d["updated"], reverse=True)
    return out


# ------------------------------------------------------------ GD library --
# Summary of the Videos/GD folders for the hub's storage mosaic.

LIB_CACHE: dict = {"t": 0.0, "data": None}
VIDEO_EXTS = {".mp4", ".mkv", ".mov", ".webm", ".avi", ".m4v", ".flv", ".ts"}


def _scan(folder: str, recent: list | None = None, depth: int = 0) -> tuple[int, int]:
    size = files = 0
    try:
        for e in os.scandir(folder):
            if e.is_dir(follow_symlinks=False):
                if depth < 6:
                    s, f = _scan(e.path, recent, depth + 1)
                    size, files = size + s, files + f
            elif e.is_file():
                st = e.stat()
                size, files = size + st.st_size, files + 1
                if recent is not None and os.path.splitext(e.name)[1].lower() in VIDEO_EXTS:
                    recent.append({"path": e.path, "name": e.name,
                                   "size": st.st_size, "mtime": st.st_mtime})
    except OSError:
        pass
    return size, files


def gd_library(force: bool = False) -> dict:
    if not force and LIB_CACHE["data"] and time.time() - LIB_CACHE["t"] < 20:
        return LIB_CACHE["data"]
    root = osutil.gd_root()
    cats, recent = [], []
    try:
        dirs = sorted(e.name for e in os.scandir(root) if e.is_dir())
    except OSError:
        dirs = []
    for name in dirs:
        collect = recent if name in ("00_Raw-OBS", "01_Clips-NVIDIA") else None
        size, files = _scan(os.path.join(root, name), collect)
        label = re.sub(r"^\d+_", "", name).replace("-", " ").replace("_", " ").strip()
        cats.append({"id": name, "label": label or name, "size": size, "files": files,
                     "path": os.path.join(root, name)})
    recent.sort(key=lambda r: r["mtime"], reverse=True)
    try:
        du = shutil.disk_usage(root if os.path.isdir(root) else osutil.videos_dir())
        disk = {"total": du.total, "free": du.free}
    except OSError:
        disk = None
    data = {"root": root, "projectsRoot": PROJECTS, "categories": cats,
            "recent": recent[:12], "disk": disk}
    LIB_CACHE.update(t=time.time(), data=data)
    return data


THUMB_LOCK = threading.Semaphore(3)


def clip_thumb(path: str) -> str | None:
    """Poster frame for a clip in the GD library (hub cards). Only files
    under the GD root are accepted; results are cached by path+mtime."""
    try:
        real = os.path.realpath(path)
        root = os.path.realpath(osutil.gd_root())
        if os.path.commonpath([real, root]) != root or not os.path.isfile(real):
            return None
        if os.path.splitext(real)[1].lower() not in VIDEO_EXTS:
            return None
        st = os.stat(real)
    except (OSError, ValueError):
        return None
    key = hashlib.sha1(f"{real}|{st.st_size}|{int(st.st_mtime)}".encode()).hexdigest()[:16]
    out = os.path.join(osutil.cache_dir(), "clipthumbs", key + ".jpg")
    if os.path.exists(out):
        return out
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with THUMB_LOCK:
        for t in ("2", "0"):
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-max_error_rate", "1", "-ss", t,
                            "-i", real, "-frames:v", "1",
                            "-vf", "setparams=color_trc=bt709,scale=480:-2", "-q:v", "4", out],
                           capture_output=True, timeout=60)
            if os.path.exists(out):
                return out
    return None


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
                                stderr=subprocess.PIPE, text=True,
                                encoding="utf-8", errors="replace")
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
            tab = parse_qs(urlparse(self.path).query).get("tab", [""])[0]
            if re.fullmatch(TAB_RE, tab):
                tab_seen(tab)
            return self._json({"ok": True})
        if path == "/api/state":
            return self._json({
                "encoders": ENCODERS, "fonts": [{"id": f["id"], "name": f["name"]} for f in FONTS],
                "presets": {k: {kk: vv for kk, vv in v.items()} for k, v in export.PRESETS.items()},
                "videosDir": osutil.videos_dir(), "projectsRoot": PROJECTS,
                "platform": "windows" if osutil.IS_WIN else "linux",
                "tabs": len(TABS),
            })
        if path == "/api/library":
            return self._json(gd_library())
        if path == "/api/clipthumb":
            q = parse_qs(urlparse(self.path).query).get("p", [""])[0]
            thumb = clip_thumb(q)
            return self._send_file(thumb, "image/jpeg") if thumb else self._err("no", 404)
        m = re.fullmatch(r"/api/media/([0-9a-f]{16})", path)
        if m:
            info = STORE.get(m.group(1))
            return self._json(info) if info else self._err("no existe", 404)
        m = re.fullmatch(r"/api/export/([0-9a-f]+)", path)
        if m and m.group(1) in JOBS:
            j = {k: v for k, v in JOBS[m.group(1)].items() if k != "proc"}
            return self._json(j)
        if path == "/api/projects":
            return self._json(list_projects())
        m = re.fullmatch(r"/api/projects/(" + PID_RE + ")", path)
        if m:
            try:
                folder = project_dir(m.group(1))
                with open(os.path.join(folder, PROJECT_FILE), encoding="utf-8") as f:
                    doc = json.load(f)
            except (OSError, json.JSONDecodeError):
                return self._err("no existe", 404)
            doc["folder"] = folder
            doc["exportsDir"] = os.path.join(folder, EXPORTS)
            return self._json(doc)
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
                paths = osutil.pick("open", osutil.import_dir())
            elif kind == "export":
                paths = osutil.pick("save_mp4", osutil.videos_dir(), body.get("suggest"))
                paths = [p if p.lower().endswith(".mp4") else p + ".mp4" for p in paths]
            elif kind == "project_save":
                start = body.get("folder") or osutil.videos_dir()
                name = slugify(body.get("name") or "proyecto") + ".scut"
                paths = osutil.pick("save_scut", start, os.path.join(start, name))
                paths = [p if p.endswith(".scut") else p + ".scut" for p in paths]
            elif kind == "project_open":
                paths = osutil.pick("open_scut", PROJECTS if os.path.isdir(PROJECTS)
                                    else osutil.videos_dir())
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

        if path == "/api/projects":
            # create: optional "project"/"path" (e.g. an opened .scut file)
            pid, doc = create_project({"project": body.get("project") or {},
                                       "path": body.get("path")})
            return self._json({"id": pid, "updated": doc["updated"]})
        m = re.fullmatch(r"/api/projects/(" + PID_RE + r")(/delete|/duplicate|/reveal)?", path)
        if m:
            pid, action = m.group(1), m.group(2)
            folder = project_dir(pid)
            p = os.path.join(folder, PROJECT_FILE)
            if action == "/delete":
                # The whole folder (with its exports) goes to the Recycle Bin.
                # Source clips live elsewhere and are never touched.
                with LIB_LOCK:
                    osutil.trash(folder)
                return self._json({"ok": True})
            if action == "/reveal":
                osutil.reveal(folder)
                return self._json({"ok": True})
            if action == "/duplicate":
                with open(p, encoding="utf-8") as f:
                    doc = json.load(f)
                proj = doc.get("project") or {}
                proj["name"] = (proj.get("name") or "Proyecto") + " copia"
                nid, _ = create_project({"project": proj, "path": None})
                return self._json({"id": nid})
            if "rename" in body:
                with open(p, encoding="utf-8") as f:
                    doc = json.load(f)
                doc.setdefault("project", {})["name"] = str(body["rename"])[:200]
                write_project(pid, doc)
                return self._json({"ok": True})
            doc = write_project(pid, {"project": body.get("project") or {},
                                      "path": body.get("path")})
            return self._json({"ok": True, "updated": doc["updated"],
                               "folder": project_dir(pid)})

        if path == "/api/project/save":
            p = os.path.abspath(os.path.expanduser(body["path"]))
            with open(p, "w", encoding="utf-8") as f:
                json.dump(body["project"], f, ensure_ascii=False, indent=1)
            return self._json({"ok": True})

        if path == "/api/project/load":
            with open(body["path"], encoding="utf-8") as f:
                return self._json(json.load(f))

        if path == "/api/bye":
            # POST + X-SimpleCut (checked above), so other sites can't close us
            tab = str(body.get("tab", ""))
            if re.fullmatch(TAB_RE, tab):
                tab_gone(tab)
            return self._json({"ok": True})

        if path == "/api/reveal":
            target = os.path.abspath(body.get("path", ""))
            if not os.path.exists(target):
                target = os.path.dirname(target)
            if os.path.exists(target):
                osutil.reveal(target)
            return self._json({"ok": True})

        return self._err("no encontrado", 404)


def start(port: int = 0) -> ThreadingHTTPServer:
    os.makedirs(PROJECTS, exist_ok=True)
    ENCODERS.update(export.probe_encoders())
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv
