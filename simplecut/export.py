"""Build ffmpeg export commands from a SimpleCut project.

The project model (JSON, shared with the web UI):

    {
      "canvas": {"w": 1920, "h": 1080},
      "fps": 30,
      "media": {id: {"path", "duration", "hasVideo", "audio": [{"title", ...}]}},
      "main":  [{"id", "mediaId", "in", "out", "fit", "zoom", "panX", "panY",
                 "vFadeIn", "vFadeOut",
                 "aFadeIn", "aFadeOut", "audio": [{"volume", "muted"}]}],
      "audio": [{"id", "mediaId", "stream", "start", "in", "out", "volume",
                 "aFadeIn", "aFadeOut"}],
      "texts": [{"id", "text", "start", "dur", "x", "y", "size", "color",
                 "font", "outline", "box", "fadeIn", "fadeOut"}]
    }

Main-track clips play back to back (magnetic track, like CapCut). Every audio
stream of a main clip's source (e.g. mic + desktop in an OBS .mkv) is kept as
its own lane with volume / mute / fades.
"""

from __future__ import annotations

import os
import subprocess

from .media import SANE_COLOR, TOLERANT

# ---------------------------------------------------------------- presets ---

PRESETS = {
    "whatsapp": {
        "label": "WhatsApp",
        "desc": "720p · 30 fps · H.264 + AAC · MP4 optimizado. Se ve bien y "
                "WhatsApp casi no lo vuelve a comprimir.",
        "long": 1280, "fps_max": 30, "crf": 23, "maxrate": 2_000_000,
        "bpp": 0.075, "abr": 128_000, "level": "3.1", "speed": "medium",
        "tag": "Recomendado",
    },
    "whatsapp_size": {
        "label": "WhatsApp (tamaño máximo)",
        "desc": "Igual que WhatsApp pero ajusta la calidad para no pasar de "
                "los MB que indiques. Útil para videos largos.",
        "long": 1280, "fps_max": 30, "target_mb": 16, "abr": 96_000,
        "level": "3.1", "speed": "medium",
    },
    "social": {
        "label": "Reels / TikTok / Shorts",
        "desc": "1080p · hasta 60 fps · alta calidad para redes.",
        "long": 1920, "fps_max": 60, "crf": 20, "maxrate": 12_000_000,
        "bpp": 0.1, "abr": 192_000, "speed": "medium",
    },
    "hd1080": {
        "label": "Alta calidad 1080p",
        "desc": "1080p · fps del proyecto · para YouTube o archivo.",
        "long": 1920, "fps_max": 60, "crf": 18, "bpp": 0.13,
        "abr": 192_000, "speed": "medium",
    },
    "original": {
        "label": "Máxima calidad",
        "desc": "Resolución del lienzo · casi sin pérdida. Archivos grandes.",
        "long": None, "fps_max": 120, "crf": 15, "bpp": 0.2,
        "abr": 256_000, "speed": "slow",
    },
    "draft": {
        "label": "Borrador rápido",
        "desc": "480p · exporta muy rápido para revisar.",
        "long": 854, "fps_max": 30, "crf": 28, "bpp": 0.06,
        "abr": 96_000, "speed": "veryfast",
    },
}

ENCODER_ORDER = ["libx264", "h264_nvenc", "h264_vaapi", "libopenh264"]


def _even(v: float) -> int:
    v = int(round(v))
    return max(2, v - (v % 2))


def output_size(canvas_w: int, canvas_h: int, long_side: int | None):
    """Scale the canvas so its long side is at most `long_side`."""
    if not long_side or max(canvas_w, canvas_h) <= long_side:
        return _even(canvas_w), _even(canvas_h)
    f = long_side / max(canvas_w, canvas_h)
    return _even(canvas_w * f), _even(canvas_h * f)


# ------------------------------------------------------- encoder probing ---

def find_vaapi_device() -> str | None:
    base = "/dev/dri"
    try:
        nodes = sorted(n for n in os.listdir(base) if n.startswith("renderD"))
    except OSError:
        return None
    # Prefer Intel / AMD (VAAPI capable); NVIDIA is handled by nvenc.
    for n in nodes:
        try:
            with open(f"/sys/class/drm/{n}/device/vendor") as f:
                vendor = f.read().strip()
        except OSError:
            continue
        if vendor in ("0x8086", "0x1002"):
            return f"{base}/{n}"
    return None


def probe_encoders(ffmpeg: str = "ffmpeg") -> dict:
    """Return which H.264/AAC encoders actually work on this machine."""
    try:
        listing = subprocess.run([ffmpeg, "-hide_banner", "-encoders"],
                                 capture_output=True, text=True, timeout=20).stdout
    except Exception:
        listing = ""
    works = []
    vaapi_dev = find_vaapi_device()
    for enc in ENCODER_ORDER:
        if f" {enc} " not in listing:
            continue
        cmd = [ffmpeg, "-hide_banner", "-v", "error"]
        vf = "format=yuv420p"
        if enc == "h264_vaapi":
            if not vaapi_dev:
                continue
            cmd += ["-vaapi_device", vaapi_dev]
            vf = "format=nv12,hwupload"
        cmd += ["-f", "lavfi", "-i", "color=c=black:s=320x240:r=30:d=0.2",
                "-vf", vf, "-frames:v", "3", "-c:v", enc, "-f", "null", "-"]
        try:
            r = subprocess.run(cmd, capture_output=True, timeout=30)
            if r.returncode == 0:
                works.append(enc)
        except Exception:
            pass
    aac = "libfdk_aac" if " libfdk_aac " in listing else "aac"
    # Can this ffmpeg decode common camera / OBS codecs natively?
    try:
        decs = subprocess.run([ffmpeg, "-hide_banner", "-decoders"],
                              capture_output=True, text=True, timeout=20).stdout
    except Exception:
        decs = ""
    full = " h264 " in decs and " hevc " in decs
    return {"video": works, "audio": aac, "vaapi_device": vaapi_dev,
            "full_decoders": full, "hevc": " hevc " in decs}


# ------------------------------------------------------------ helpers -------

def _f(x: float) -> str:
    return f"{float(x):.4f}".rstrip("0").rstrip(".") or "0"


def _esc_path(p: str) -> str:
    """Escape a path for use as a filter option value inside filter_complex."""
    # ffmpeg accepts forward slashes on Windows; backslashes would be eaten
    # by the filter-graph escaping.
    p = p.replace("\\", "/")
    if "'" not in p:
        # Quotes protect , ; [ ] at the graph level (and are stripped there);
        # the option parser then still splits on ':', so a drive letter
        # (C:/...) needs its colon escaped for that second level.
        return "'" + p.replace(":", "\\:") + "'"
    for ch in "\\':,;[]":
        p = p.replace(ch, "\\" + ch)
    return p


def _hex(color: str) -> str:
    c = (color or "#ffffff").lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    return "0x" + c[:6]


def clip_dur(c: dict) -> float:
    return max(0.0, float(c["out"]) - float(c["in"]))


def project_duration(p: dict) -> float:
    end = sum(clip_dur(c) for c in p.get("main", []))
    for a in p.get("audio", []):
        end = max(end, float(a["start"]) + clip_dur(a))
    for t in p.get("texts", []):
        end = max(end, float(t["start"]) + float(t["dur"]))
    return end


def _afade(fi: float, fo: float, dur: float) -> str:
    s = ""
    fi = min(float(fi or 0), dur)
    fo = min(float(fo or 0), dur)
    if fi > 0:
        s += f",afade=t=in:st=0:d={_f(fi)}"
    if fo > 0:
        s += f",afade=t=out:st={_f(dur - fo)}:d={_f(fo)}"
    return s


def _framed_chain(src: str, out: str, fit: str, W: int, H: int, tag: str,
                  zoom: float, px: float, py: float) -> str:
    """Clip framed with zoom and position: the fitted picture is scaled by
    `zoom`, centred, then moved by px/py canvas widths/heights (-1..1,
    0 = centred). Anything outside the canvas is cropped by the overlay.
    Same maths as frameTransform() in app.js."""
    mode = "increase" if fit == "cover" else "decrease"
    fg = (f"[fg{tag}]scale={_even(W * zoom)}:{_even(H * zoom)}:"
          f"force_original_aspect_ratio={mode}:force_divisible_by=2[fs{tag}]")
    if fit == "blur":
        bw, bh = _even(W / 6), _even(H / 6)
        bg = (f"[bg{tag}]scale={bw}:{bh}:force_original_aspect_ratio=increase,"
              f"crop={bw}:{bh},boxblur=8:2,scale={W}:{H}[bb{tag}]")
    else:  # black canvas that keeps the source's timing
        bg = f"[bg{tag}]scale={W}:{H},drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill[bb{tag}]"
    x = f"(W-w)/2+{_f(px * W)}"
    y = f"(H-h)/2+{_f(py * H)}"
    return (f"{src}split=2[bg{tag}][fg{tag}];{bg};{fg};"
            f"[bb{tag}][fs{tag}]overlay=x={x}:y={y}{out}")


def _fit_chain(src: str, out: str, fit: str, W: int, H: int, tag: str,
               zoom: float = 1.0, px: float = 0.0, py: float = 0.0) -> str:
    if abs(zoom - 1) > 1e-3 or abs(px) > 1e-3 or abs(py) > 1e-3:
        return _framed_chain(src, out, fit, W, H, tag, max(zoom, 0.1),
                             max(-1.0, min(1.0, px)), max(-1.0, min(1.0, py)))
    if fit == "cover":
        return (f"{src}scale={W}:{H}:force_original_aspect_ratio=increase,"
                f"crop={W}:{H}{out}")
    if fit == "blur":
        bw, bh = _even(W / 6), _even(H / 6)
        return (f"{src}split=2[bg{tag}][fg{tag}];"
                f"[bg{tag}]scale={bw}:{bh}:force_original_aspect_ratio=increase,"
                f"crop={bw}:{bh},boxblur=8:2,scale={W}:{H}[bb{tag}];"
                f"[fg{tag}]scale={W}:{H}:force_original_aspect_ratio=decrease[fs{tag}];"
                f"[bb{tag}][fs{tag}]overlay=(W-w)/2:(H-h)/2{out}")
    return (f"{src}scale={W}:{H}:force_original_aspect_ratio=decrease,"
            f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black{out}")


# ---------------------------------------------------------- the builder ----

def build_command(project: dict, preset_id: str, encoders: dict, out_path: str,
                  workdir: str, fonts: dict, target_mb: float | None = None,
                  separate_audio: bool = False, ffmpeg: str = "ffmpeg"):
    """Return (argv, total_duration, info) for exporting `project`."""
    preset = dict(PRESETS[preset_id])
    media = project["media"]
    main = [c for c in project.get("main", []) if clip_dur(c) > 0.01]
    free_audio = [a for a in project.get("audio", []) if clip_dur(a) > 0.01]
    texts = [t for t in project.get("texts", [])
             if float(t.get("dur", 0)) > 0.01 and str(t.get("text", "")).strip()]
    total = project_duration({"main": main, "audio": free_audio, "texts": texts})
    if total <= 0.05:
        raise ValueError("El proyecto está vacío.")

    cw, ch = int(project["canvas"]["w"]), int(project["canvas"]["h"])
    fps = min(float(project.get("fps", 30) or 30), preset["fps_max"])
    fps_s = _f(fps)

    # Target-size preset: compute the bitrate budget, drop to 480p if tight.
    target_bitrate = None
    if "target_mb" in preset:
        mb = float(target_mb or preset["target_mb"])
        budget = mb * 1024 * 1024 * 8 * 0.93 / total - preset["abr"]
        if budget < 700_000:
            preset["long"] = 854
        if budget < 250_000:
            preset["abr"] = 64_000
            budget = mb * 1024 * 1024 * 8 * 0.93 / total - preset["abr"]
        target_bitrate = int(max(budget, 80_000))
    W, H = output_size(cw, ch, preset["long"])

    venc = (encoders.get("video") or ["libopenh264"])[0]
    aenc = encoders.get("audio", "aac")

    args = [ffmpeg, "-hide_banner", "-nostdin", "-y", *TOLERANT]
    if venc == "h264_vaapi":
        args += ["-vaapi_device", encoders["vaapi_device"]]
    graph: list[str] = []
    n_in = 0

    def add_input(path: str, start: float, dur: float) -> int:
        nonlocal n_in
        # Input seeking: fast and frame-accurate when transcoding.
        args.extend(["-ss", _f(start), "-t", _f(dur + 0.25), "-i", path])
        n_in += 1
        return n_in - 1

    # ---- video track ----
    vlabels = []
    audio_parts: dict[int, list[str]] = {}
    group_titles: dict[int, str] = {}
    t_cursor = 0.0
    for i, c in enumerate(main):
        m = media[c["mediaId"]]
        d = clip_dur(c)
        idx = add_input(m["path"], float(c["in"]), d)
        chain = _fit_chain(
            f"[{idx}:v:0]{SANE_COLOR},setpts=PTS-STARTPTS,fps={fps_s},",
            f"[fit{i}]", c.get("fit", "contain"), W, H, str(i),
            float(c.get("zoom") or 1), float(c.get("panX") or 0), float(c.get("panY") or 0))
        graph.append(chain)
        v = f"[fit{i}]setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=2"
        fi = min(float(c.get("vFadeIn") or 0), d)
        fo = min(float(c.get("vFadeOut") or 0), d)
        v += f",trim=duration={_f(d)},setpts=PTS-STARTPTS"
        if fi > 0:
            v += f",fade=t=in:st=0:d={_f(fi)}"
        if fo > 0:
            v += f",fade=t=out:st={_f(d - fo)}:d={_f(fo)}"
        graph.append(v + f"[v{i}]")
        vlabels.append(f"[v{i}]")

        for s, st in enumerate(m.get("audio", [])):
            settings = (c.get("audio") or [])
            cfg = settings[s] if s < len(settings) else {}
            vol = float(cfg.get("volume", 1.0))
            if cfg.get("muted") or vol <= 0.001:
                continue
            lab = f"[a{i}_{s}]"
            delay = int(round(t_cursor * 1000))
            graph.append(
                f"[{idx}:a:{s}]asetpts=PTS-STARTPTS,aresample=48000,"
                f"aformat=sample_fmts=fltp:channel_layouts=stereo,"
                f"volume={_f(vol)},apad,atrim=0:{_f(d)}"
                f"{_afade(c.get('aFadeIn'), c.get('aFadeOut'), d)},"
                f"adelay={delay}:all=1{lab}")
            g = s if separate_audio else 0
            audio_parts.setdefault(g, []).append(lab)
            group_titles.setdefault(
                g, (st.get("title") or f"Audio {s + 1}") if separate_audio else "Mezcla")
        t_cursor += d

    main_len = t_cursor
    if vlabels:
        graph.append("".join(vlabels) + f"concat=n={len(vlabels)}:v=1:a=0[vcat]")
    else:
        graph.append(f"color=c=black:s={W}x{H}:r={fps_s}:d={_f(total)},"
                     f"format=yuv420p[vcat]")
        main_len = total
    vcur = "[vcat]"
    if total - main_len > 0.01:
        graph.append(f"{vcur}tpad=stop_mode=add:stop_duration="
                     f"{_f(total - main_len + 0.1)}:color=black[vpad]")
        vcur = "[vpad]"

    # ---- free audio clips (music, voice-over) ----
    for j, a in enumerate(free_audio):
        m = media[a["mediaId"]]
        d = clip_dur(a)
        vol = float(a.get("volume", 1.0))
        if a.get("muted") or vol <= 0.001:
            continue
        idx = add_input(m["path"], float(a["in"]), d)
        s = int(a.get("stream", 0))
        lab = f"[fa{j}]"
        delay = int(round(float(a["start"]) * 1000))
        graph.append(
            f"[{idx}:a:{s}]asetpts=PTS-STARTPTS,aresample=48000,"
            f"aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"volume={_f(vol)},apad,atrim=0:{_f(d)}"
            f"{_afade(a.get('aFadeIn'), a.get('aFadeOut'), d)},"
            f"adelay={delay}:all=1{lab}")
        audio_parts.setdefault(0, []).append(lab)
        group_titles.setdefault(0, "Mezcla")

    # ---- text overlays ----
    for k, t in enumerate(texts):
        tf = os.path.join(workdir, f"text{k}.txt")
        with open(tf, "w", encoding="utf-8") as fh:
            fh.write(str(t["text"]).replace("\r\n", "\n").strip("\n"))
        fontfile = fonts.get(t.get("font")) or next(iter(fonts.values()))
        fs = max(6, int(round(float(t.get("size", 0.06)) * H)))
        s0, s1 = float(t["start"]), float(t["start"]) + float(t["dur"])
        fi = float(t.get("fadeIn") or 0)
        fo = float(t.get("fadeOut") or 0)
        alpha = "1"
        if fi > 0 or fo > 0:
            a_in = f"min(1,(t-{_f(s0)})/{_f(fi)})" if fi > 0 else "1"
            a_out = f"min(1,({_f(s1)}-t)/{_f(fo)})" if fo > 0 else "1"
            alpha = f"max(0,min({a_in},{a_out}))"
        opts = [
            f"fontfile={_esc_path(fontfile)}",
            f"textfile={_esc_path(tf)}",
            "expansion=none", "text_align=C",
            f"fontsize={fs}", f"fontcolor={_hex(t.get('color'))}",
            f"line_spacing={int(fs * 0.12)}",
            f"x='{_f(float(t.get('x', 0.5)))}*w-text_w/2'",
            f"y='{_f(float(t.get('y', 0.5)))}*h-text_h/2'",
            f"enable='between(t,{_f(s0)},{_f(s1)})'",
            f"alpha='{alpha}'",
        ]
        if t.get("outline", True):
            opts += [f"borderw={max(1, int(round(fs * 0.07)))}",
                     f"bordercolor={_hex(t.get('outlineColor', '#000000'))}"]
        if t.get("box"):
            opts += ["box=1", f"boxcolor={_hex(t.get('boxColor', '#000000'))}@0.6",
                     f"boxborderw={int(fs * 0.3)}"]
        graph.append(f"{vcur}drawtext=" + ":".join(opts) + f"[vt{k}]")
        vcur = f"[vt{k}]"

    vtail = f"trim=duration={_f(total)},format=yuv420p"
    if venc == "h264_vaapi":
        vtail += ",format=nv12,hwupload"
    graph.append(f"{vcur}{vtail}[vout]")

    # ---- audio mix ----
    out_audio = []
    if not audio_parts:
        audio_parts = {0: []}
    for g in sorted(audio_parts):
        parts = audio_parts[g]
        lab = f"[aout{g}]"
        tail = f"apad,atrim=0:{_f(total)},asetpts=PTS-STARTPTS"
        if not parts:
            graph.append(f"anullsrc=r=48000:cl=stereo,{tail}{lab}")
        elif len(parts) == 1:
            graph.append(f"{parts[0]}{tail}{lab}")
        else:
            graph.append("".join(parts) +
                         f"amix=inputs={len(parts)}:normalize=0:duration=longest,"
                         f"alimiter=limit=0.97:level=0,{tail}{lab}")
        out_audio.append((lab, group_titles.get(g, "Audio")))

    args += ["-filter_complex", ";".join(graph), "-map", "[vout]"]
    for lab, _ in out_audio:
        args += ["-map", lab]

    # ---- encoder settings ----
    br_hint = int(W * H * fps * preset.get("bpp", 0.08))
    maxrate = preset.get("maxrate")
    if venc == "libx264":
        args += ["-c:v", "libx264", "-preset", preset.get("speed", "medium"),
                 "-profile:v", "high"]
        if preset.get("level"):
            args += ["-level:v", preset["level"]]
        if target_bitrate:
            args += ["-b:v", str(target_bitrate),
                     "-maxrate", str(int(target_bitrate * 1.25)),
                     "-bufsize", str(int(target_bitrate * 2))]
        else:
            args += ["-crf", str(preset["crf"])]
            if maxrate:
                args += ["-maxrate", str(maxrate), "-bufsize", str(maxrate * 2)]
    elif venc == "h264_nvenc":
        args += ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq",
                 "-profile:v", "high", "-rc", "vbr"]
        if preset.get("level"):
            args += ["-level:v", preset["level"]]
        if target_bitrate:
            args += ["-b:v", str(target_bitrate),
                     "-maxrate", str(int(target_bitrate * 1.25)),
                     "-bufsize", str(int(target_bitrate * 2))]
        else:
            args += ["-cq", str(preset["crf"] + 1), "-b:v", "0"]
            if maxrate:
                args += ["-maxrate", str(maxrate), "-bufsize", str(maxrate * 2)]
    elif venc == "h264_vaapi":
        br = target_bitrate or min(br_hint, maxrate or br_hint)
        args += ["-c:v", "h264_vaapi", "-profile:v", "high", "-rc_mode", "VBR",
                 "-b:v", str(br), "-maxrate", str(int(br * 1.5))]
    else:  # libopenh264 (bitrate-based only)
        br = target_bitrate or min(br_hint, maxrate or br_hint)
        args += ["-c:v", "libopenh264", "-profile:v", "high",
                 "-rc_mode", "bitrate", "-b:v", str(br),
                 "-maxrate", str(int(br * 1.3)), "-allow_skip_frames", "0"]
    if venc != "h264_vaapi":
        args += ["-pix_fmt", "yuv420p"]
    args += ["-r", fps_s, "-g", str(int(round(fps * 2))),
             "-c:a", aenc, "-b:a", str(preset["abr"]), "-ar", "48000", "-ac", "2"]
    for k, (_, title) in enumerate(out_audio):
        args += [f"-metadata:s:a:{k}", f"title={title}"]
        if k == 0:
            args += ["-disposition:a:0", "default"]
    args += ["-t", _f(total), "-movflags", "+faststart",
             "-progress", "pipe:1", "-nostats", "-f", "mp4", out_path]
    info = {"encoder": venc, "width": W, "height": H, "fps": fps,
            "target_bitrate": target_bitrate, "duration": total}
    return args, total, info
