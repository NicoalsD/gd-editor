"""Media probing and preview proxies.

Video the browser can decode (H.264/VP8/VP9/AV1) is previewed straight from
the original file. Every imported file gets a cache folder with:
  proxy.webm      small VP8 video (no audio), only for codecs the browser
                  can't decode (HEVC, ProRes...) or if direct playback fails
  a{N}.webm       one Opus file per audio stream (so each track can be mixed);
                  copied without re-encoding when already Opus/Vorbis
  a{N}.peaks      waveform peaks (50 per second, 0-255)
  thumb.jpg       poster frame
Proxies use VP8/Opus because every browser engine plays them.
"""

from __future__ import annotations

import array
import hashlib
import json
import os
import subprocess
import threading

from .osutil import cache_dir

CACHE = cache_dir()
PEAKS_PER_SEC = 50
PEAK_RATE = 4000  # samples/s used for waveform analysis

AUDIO_EXT = {".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".wma"}
# Codecs Chromium/Firefox decode natively: such files are previewed directly
# from the original, like CapCut does, instead of waiting for a proxy.
DIRECT_VCODECS = {"h264", "vp8", "vp9", "av1"}
DIRECT_CONTAINERS = {".mp4", ".m4v", ".mov", ".mkv", ".webm"}
COPY_ACODECS = {"opus", "vorbis"}  # can go into .webm without re-encoding
# Damaged recordings (e.g. an NVIDIA instant replay saved badly) carry
# garbage colour metadata that ffmpeg 9's scaler rejects, and enough
# decode errors to trip ffmpeg's default abort threshold. Every video
# filter chain starts with SANE_COLOR and every command that decodes
# video passes TOLERANT, so a damaged clip still previews/exports.
SANE_COLOR = "setparams=color_trc=bt709"
TOLERANT = ["-max_error_rate", "1"]
DECODE_ERR = ("error while decoding", "no frame!", "missing picture", "out of range")


def media_id(path: str) -> str:
    st = os.stat(path)
    key = f"{os.path.realpath(path)}|{st.st_size}|{int(st.st_mtime)}"
    return hashlib.sha1(key.encode()).hexdigest()[:16]


def _fps(s: str | None) -> float:
    try:
        n, d = (s or "0/1").split("/")
        return float(n) / float(d) if float(d) else 0.0
    except Exception:
        return 0.0


def probe(path: str) -> dict:
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json",
         "-show_format", "-show_streams", path],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or "No se pudo leer el archivo")
    data = json.loads(r.stdout)
    fmt = data.get("format", {})
    vstreams = [s for s in data["streams"] if s["codec_type"] == "video"
                and not s.get("disposition", {}).get("attached_pic")]
    astreams = [s for s in data["streams"] if s["codec_type"] == "audio"]
    dur = float(fmt.get("duration") or 0)
    info = {
        "id": media_id(path), "path": os.path.abspath(path),
        "name": os.path.basename(path), "duration": dur,
        "size": int(fmt.get("size") or 0),
        "container": fmt.get("format_name", ""),
        "hasVideo": bool(vstreams), "audio": [], "direct": False,
    }
    if vstreams:
        v = vstreams[0]
        w, h = int(v.get("width", 0)), int(v.get("height", 0))
        rot = 0
        for sd in v.get("side_data_list", []) or []:
            if "rotation" in sd:
                rot = int(sd["rotation"])
        rot = int(v.get("tags", {}).get("rotate", rot))
        if abs(rot) % 180 == 90:
            w, h = h, w
        fps = _fps(v.get("avg_frame_rate")) or _fps(v.get("r_frame_rate")) or 30
        vcodec = v.get("codec_name")
        pix = v.get("pix_fmt") or ""
        # H.264 decoding in browsers is 8-bit 4:2:0 only.
        direct = (vcodec in DIRECT_VCODECS
                  and os.path.splitext(path)[1].lower() in DIRECT_CONTAINERS
                  and (vcodec != "h264" or pix in ("yuv420p", "yuvj420p")))
        info.update(width=w, height=h, fps=round(fps, 3), vcodec=vcodec,
                    direct=direct)
        if not dur:
            info["duration"] = float(v.get("duration") or 0)
    for i, a in enumerate(astreams):
        tags = {k.lower(): v for k, v in (a.get("tags", {}) or {}).items()}
        title = (tags.get("title") or "").strip()
        handler = (tags.get("handler_name") or "").strip()
        if not title and handler not in ("", "SoundHandler", "SoundHandle"):
            title = handler
        info["audio"].append({
            "index": i, "codec": a.get("codec_name"),
            "channels": a.get("channels", 2),
            "title": title or f"Pista {i + 1}",
            "lang": tags.get("language", ""),
        })
        if not info["duration"]:
            info["duration"] = float(a.get("duration") or 0)
    return info


class MediaStore:
    """Thread-safe registry of imported media and their proxy jobs."""

    def __init__(self):
        self.items: dict[str, dict] = {}
        self.lock = threading.Lock()
        os.makedirs(CACHE, exist_ok=True)

    def folder(self, mid: str) -> str:
        return os.path.join(CACHE, "media", mid)

    def get(self, mid: str) -> dict | None:
        with self.lock:
            m = self.items.get(mid)
            return dict(m) if m else None

    def import_file(self, path: str) -> dict:
        info = probe(path)
        mid = info["id"]
        with self.lock:
            if mid in self.items:
                return dict(self.items[mid])
        folder = self.folder(mid)
        os.makedirs(folder, exist_ok=True)
        has = lambda f: os.path.exists(os.path.join(folder, f))  # noqa: E731
        # "fast" = audio/thumb/peaks ready; "done" = VP8 proxy ready (older
        # caches only have "done", which also implies audio).
        assets = has("fast") or has("done")
        vproxy = has("done") and has("proxy.webm")
        vsrc = None
        if info["hasVideo"]:
            vsrc = "source" if info["direct"] else ("proxy" if vproxy else None)
        info.update(proxy="ready" if assets else "pending",
                    progress=1.0 if assets else 0.0, error=None, vsrc=vsrc,
                    vprogress=1.0 if vproxy else 0.0, verror=None, vjob=False,
                    damaged=False)
        with self.lock:
            self.items[mid] = info
        if not assets:
            threading.Thread(target=self._prepare, args=(mid,), daemon=True).start()
        elif info["hasVideo"] and vsrc is None:
            self._start_video_proxy(mid)
        return dict(info)

    def request_proxy(self, mid: str) -> dict | None:
        """The browser couldn't decode the original: switch to the VP8 proxy."""
        with self.lock:
            m = self.items.get(mid)
            if not m or not m["hasVideo"]:
                return dict(m) if m else None
            m["direct"] = False
            if m["vsrc"] == "source":
                ok = all(os.path.exists(os.path.join(self.folder(mid), f))
                         for f in ("done", "proxy.webm"))
                m["vsrc"] = "proxy" if ok else None
            start = m["vsrc"] is None and m["proxy"] == "ready"
        if start:
            self._start_video_proxy(mid)
        return self.get(mid)

    def _set(self, mid, **kw):
        with self.lock:
            self.items[mid].update(kw)

    def _ffmpeg_progress(self, cmd, dur, on_progress):
        cmd = cmd + ["-progress", "pipe:1", "-nostats"]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True,
                                encoding="utf-8", errors="replace")
        # Drain stderr concurrently. Damaged sources (NVIDIA instant-replay
        # clips start mid-GOP) make ffmpeg log thousands of decode errors;
        # if nobody reads them the pipe fills, ffmpeg blocks and progress
        # sits at 0% forever. Keep only the tail for the error message.
        tail: list[str] = []
        bad = [0]

        def drain():
            for line in proc.stderr:
                if any(k in line for k in DECODE_ERR):
                    bad[0] += 1
                tail.append(line)
                del tail[:-30]
        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        for line in proc.stdout:
            if line.startswith("out_time_us="):
                try:
                    on_progress(min(0.99, int(line.split("=")[1]) / 1e6 / dur))
                except ValueError:
                    pass
        code = proc.wait()
        reader.join(timeout=5)
        if code != 0:
            raise RuntimeError("".join(tail).strip()[-600:] or "ffmpeg falló")
        return bad[0]

    def _prepare(self, mid: str):
        """Fast phase: thumbnail, per-track audio and waveform peaks.
        Opus/Vorbis audio is copied as-is (no re-encode), so this takes
        seconds even for long recordings; video is played from the source."""
        m = self.get(mid)
        folder = self.folder(mid)
        src = m["path"]
        dur = max(m["duration"], 0.1)
        self._set(mid, proxy="working")
        thumb = None
        try:
            if m["hasVideo"]:
                t = min(1.0, dur / 3)
                thumb = threading.Thread(target=subprocess.run, daemon=True, args=(
                    ["ffmpeg", "-v", "error", "-y", *TOLERANT, "-ss", f"{t:.2f}", "-i", src,
                     "-frames:v", "1", "-vf", SANE_COLOR + ",scale=-2:180", "-q:v", "4",
                     os.path.join(folder, "thumb.jpg")],), kwargs={
                    "capture_output": True, "timeout": 120})
                thumb.start()
            if m["audio"]:
                prog = lambda p: self._set(mid, progress=p)  # noqa: E731
                try:
                    self._ffmpeg_progress(self._audio_cmd(m, folder, copy=True), dur, prog)
                except RuntimeError:
                    self._ffmpeg_progress(self._audio_cmd(m, folder, copy=False), dur, prog)
                for a in m["audio"]:
                    raw = os.path.join(folder, f"a{a['index']}.raw")
                    self._write_peaks(raw, os.path.join(folder, f"a{a['index']}.peaks"))
                    os.remove(raw)
            if thumb:
                thumb.join()
            open(os.path.join(folder, "fast"), "w").close()
            self._set(mid, proxy="ready", progress=1.0)
        except Exception as e:  # noqa: BLE001
            self._set(mid, proxy="error", error=str(e))
            return
        m = self.get(mid)
        if m["hasVideo"] and m["vsrc"] is None:
            self._start_video_proxy(mid)

    @staticmethod
    def _audio_cmd(m: dict, folder: str, copy: bool) -> list[str]:
        cmd = ["ffmpeg", "-hide_banner", "-v", "error", "-y", "-i", m["path"]]
        for a in m["audio"]:
            i = a["index"]
            if copy and a["codec"] in COPY_ACODECS and (a["channels"] or 2) <= 2:
                cmd += ["-map", f"0:a:{i}", "-c:a", "copy"]
            else:
                cmd += ["-map", f"0:a:{i}", "-c:a", "libopus", "-b:a", "96k", "-ac", "2"]
            cmd += ["-vn", "-f", "webm", os.path.join(folder, f"a{i}.webm")]
            cmd += ["-map", f"0:a:{i}", "-ac", "1", "-ar", str(PEAK_RATE),
                    "-f", "s16le", "-c:a", "pcm_s16le", "-vn",
                    os.path.join(folder, f"a{i}.raw")]
        return cmd

    def _start_video_proxy(self, mid: str):
        with self.lock:
            m = self.items[mid]
            if m["vjob"]:
                return
            m["vjob"] = True
        threading.Thread(target=self._make_video_proxy, args=(mid,), daemon=True).start()

    def _make_video_proxy(self, mid: str):
        """Fallback for codecs the browser can't decode (e.g. HEVC): a small
        VP8 copy of the video. Slow, but only needed in that case."""
        m = self.get(mid)
        folder = self.folder(mid)
        fps = min(m.get("fps") or 30, 30)
        long_ = 640
        vf = (f"{SANE_COLOR},scale='if(gte(iw,ih),{long_},-2)':'if(gte(iw,ih),-2,{long_})',"
              f"fps={fps:.3f},format=yuv420p")
        cmd = ["ffmpeg", "-hide_banner", "-v", "error", "-y", *TOLERANT, "-i", m["path"],
               "-map", "0:v:0", "-vf", vf, "-c:v", "libvpx",
               "-deadline", "realtime", "-cpu-used", "8",
               "-b:v", "900k", "-g", str(int(fps // 2) or 15),
               "-threads", str(min(os.cpu_count() or 4, 8)),
               "-an", os.path.join(folder, "proxy.webm")]
        try:
            bad = self._ffmpeg_progress(cmd, max(m["duration"], 0.1),
                                        lambda p: self._set(mid, vprogress=p))
            open(os.path.join(folder, "done"), "w").close()
            self._set(mid, vsrc="proxy", vprogress=1.0, vjob=False, damaged=bad > 20)
        except Exception as e:  # noqa: BLE001
            self._set(mid, verror=str(e), vjob=False)

    @staticmethod
    def _write_peaks(raw: str, out: str):
        step = PEAK_RATE // PEAKS_PER_SEC
        samples = array.array("h")
        with open(raw, "rb") as f:
            samples.frombytes(f.read())
        peaks = bytearray()
        for i in range(0, len(samples), step):
            chunk = samples[i:i + step]
            peak = max(max(chunk), -min(chunk)) if chunk else 0
            peaks.append(min(255, int((peak / 32768) ** 0.6 * 255)))
        with open(out, "wb") as f:
            f.write(bytes(peaks))
