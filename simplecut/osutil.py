"""OS-specific glue: folders, ffmpeg lookup, file dialogs, reveal, trash.

Windows is the main target now; Linux keeps working through zenity/xdg-open.
"""

from __future__ import annotations

import base64
import os
import shutil
import subprocess
import sys

IS_WIN = sys.platform == "win32"


# ------------------------------------------------------------------ folders --

def videos_dir() -> str:
    if IS_WIN:
        d = os.path.join(os.path.expanduser("~"), "Videos")
        return d if os.path.isdir(d) else os.path.expanduser("~")
    try:
        d = subprocess.run(["xdg-user-dir", "VIDEOS"], capture_output=True,
                           text=True, timeout=5).stdout.strip()
        if d and os.path.isdir(d):
            return d
    except Exception:
        pass
    return os.path.expanduser("~")


def gd_root() -> str:
    """Root of the Geometry Dash video library (Videos/GD by default)."""
    return os.environ.get("SIMPLECUT_ROOT") or os.path.join(videos_dir(), "GD")


def projects_root() -> str:
    """Every project is a folder in here."""
    return os.environ.get("SIMPLECUT_PROJECTS") or os.path.join(gd_root(), "02_Proyectos")


def import_dir() -> str:
    """Where the import dialog starts: NVIDIA clips first, then OBS raw."""
    for sub in ("01_Clips-NVIDIA", "00_Raw-OBS"):
        d = os.path.join(gd_root(), sub)
        if os.path.isdir(d):
            return d
    return videos_dir()


def cache_dir() -> str:
    if IS_WIN:
        base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
        return os.path.join(base, "simplecut", "cache")
    return os.path.join(os.environ.get("XDG_CACHE_HOME", os.path.expanduser("~/.cache")),
                        "simplecut")


# -------------------------------------------------------- child processes --

def hide_child_consoles():
    """On Windows, start every child process (ffmpeg, ffprobe, explorer...)
    without its own console window. Without this, running under pythonw
    (the desktop shortcut) flashes a black window for every ffmpeg call."""
    if not IS_WIN or getattr(subprocess.Popen, "_sc_hidden", False):
        return
    orig = subprocess.Popen.__init__

    def init(self, *args, **kwargs):
        if not kwargs.get("creationflags"):
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        orig(self, *args, **kwargs)

    subprocess.Popen.__init__ = init
    subprocess.Popen._sc_hidden = True


# ------------------------------------------------------------------- ffmpeg --

def ensure_ffmpeg_on_path():
    """winget's Gyan.FFmpeg edits the user PATH, but shells opened before the
    install don't see it. Find the package and prepend its bin folder."""
    if shutil.which("ffmpeg") or not IS_WIN:
        return
    pkgs = os.path.join(os.environ.get("LOCALAPPDATA", ""), "Microsoft", "WinGet", "Packages")
    try:
        for pkg in os.listdir(pkgs):
            if not pkg.startswith("Gyan.FFmpeg"):
                continue
            for build in os.listdir(os.path.join(pkgs, pkg)):
                b = os.path.join(pkgs, pkg, build, "bin")
                if os.path.exists(os.path.join(b, "ffmpeg.exe")):
                    os.environ["PATH"] = b + os.pathsep + os.environ.get("PATH", "")
                    return
    except OSError:
        pass


# ------------------------------------------------------------------ dialogs --

MEDIA_EXT = ["mkv", "mp4", "mov", "webm", "avi", "m4v", "ts", "flv",
             "mp3", "wav", "m4a", "aac", "ogg", "opus", "flac"]


def _powershell(script: str) -> list[str]:
    # A top-most owner form keeps the dialog in front of the browser.
    full = ("$ErrorActionPreference='Stop';"
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8;"
            "Add-Type -AssemblyName System.Windows.Forms;"
            "$o=New-Object System.Windows.Forms.Form;$o.TopMost=$true;"
            "$o.ShowInTaskbar=$false;$o.Opacity=0;$o.Show();$o.Activate();" + script)
    enc = base64.b64encode(full.encode("utf-16-le")).decode()
    r = subprocess.run(["powershell.exe", "-NoProfile", "-STA", "-NonInteractive",
                        "-EncodedCommand", enc], capture_output=True, timeout=3600,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    out = r.stdout.decode("utf-8", "replace")
    return [p.strip() for p in out.splitlines() if p.strip()]


def _ps_str(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def _win_pick(kind: str, start: str, suggest: str | None, multiple: bool) -> list[str]:
    if kind == "open":
        filt = ("Videos y audio|" + ";".join("*." + e for e in MEDIA_EXT) + "|Todos|*.*")
        s = ("$d=New-Object System.Windows.Forms.OpenFileDialog;"
             f"$d.Title='Importar videos o audio';$d.Filter={_ps_str(filt)};"
             f"$d.Multiselect=${str(multiple).lower()};$d.InitialDirectory={_ps_str(start)};"
             "if($d.ShowDialog($o) -eq 'OK'){$d.FileNames}")
    elif kind == "open_scut":
        s = ("$d=New-Object System.Windows.Forms.OpenFileDialog;"
             "$d.Title='Abrir proyecto';$d.Filter='Proyecto SimpleCut|*.scut';"
             f"$d.InitialDirectory={_ps_str(start)};"
             "if($d.ShowDialog($o) -eq 'OK'){$d.FileName}")
    else:  # save_mp4 / save_scut
        ext = "mp4" if kind == "save_mp4" else "scut"
        label = "Video MP4" if ext == "mp4" else "Proyecto SimpleCut"
        folder, name = os.path.split(suggest or os.path.join(start, "video." + ext))
        s = ("$d=New-Object System.Windows.Forms.SaveFileDialog;"
             f"$d.Title='Guardar como';$d.Filter='{label}|*.{ext}';$d.DefaultExt='{ext}';"
             f"$d.InitialDirectory={_ps_str(folder or start)};$d.FileName={_ps_str(name)};"
             "$d.OverwritePrompt=$true;if($d.ShowDialog($o) -eq 'OK'){$d.FileName}")
    return _powershell(s)


def _zenity(args: list[str]) -> list[str]:
    if not shutil.which("zenity"):
        raise RuntimeError("Instala zenity para usar los diálogos de archivos")
    r = subprocess.run(["zenity", *args], capture_output=True, text=True)
    if r.returncode != 0:
        return []
    return [p for p in r.stdout.strip().split("\n") if p]


def pick(kind: str, start: str, suggest: str | None = None,
         multiple: bool = True) -> list[str]:
    """kind: open | open_scut | save_mp4 | save_scut. Returns chosen paths."""
    if IS_WIN:
        return _win_pick(kind, start, suggest, multiple)
    if kind == "open":
        filt = "Videos y audio | " + " ".join(f"*.{e} *.{e.upper()}" for e in MEDIA_EXT)
        return _zenity(["--file-selection", "--multiple", "--separator=\n",
                        "--title=Importar videos o audio", f"--filename={start}/",
                        f"--file-filter={filt}", "--file-filter=Todos | *"])
    if kind == "open_scut":
        return _zenity(["--file-selection", "--title=Abrir proyecto", f"--filename={start}/",
                        "--file-filter=Proyecto SimpleCut | *.scut"])
    ext = "mp4" if kind == "save_mp4" else "scut"
    return _zenity(["--file-selection", "--save", "--confirm-overwrite", "--title=Guardar como",
                    f"--filename={suggest or start + '/video.' + ext}",
                    f"--file-filter=*.{ext} | *.{ext}"])


# ----------------------------------------------------------- reveal / trash --

def reveal(path: str):
    """Show a file (selected) or a folder in the system file manager."""
    if IS_WIN:
        if os.path.isfile(path):
            subprocess.Popen(["explorer", "/select,", os.path.normpath(path)])
        else:
            os.startfile(os.path.normpath(path))  # noqa: S606 (local, user-chosen)
        return
    folder = os.path.dirname(path) if os.path.isfile(path) else path
    subprocess.Popen(["xdg-open", folder], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def trash(path: str):
    """Move a file or folder to the Recycle Bin / trash (never a hard delete)."""
    path = os.path.abspath(path)
    if IS_WIN:
        import ctypes
        from ctypes import wintypes

        class SHFILEOPSTRUCTW(ctypes.Structure):
            _fields_ = [("hwnd", wintypes.HWND), ("wFunc", wintypes.UINT),
                        ("pFrom", wintypes.LPCWSTR), ("pTo", wintypes.LPCWSTR),
                        ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", wintypes.BOOL),
                        ("hNameMappings", ctypes.c_void_p),
                        ("lpszProgressTitle", wintypes.LPCWSTR)]
        FO_DELETE, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_SILENT, FOF_NOERRORUI = 3, 0x40, 0x10, 0x4, 0x400
        op = SHFILEOPSTRUCTW(None, FO_DELETE, path + "\0", None,
                             FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI,
                             False, None, None)
        rc = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
        if rc != 0 or op.fAnyOperationsAborted:
            raise RuntimeError(f"No se pudo mover a la papelera (código {rc})")
        return
    if shutil.which("gio"):
        subprocess.run(["gio", "trash", path], check=True)
    else:
        raise RuntimeError("No hay papelera disponible (instala gio)")
