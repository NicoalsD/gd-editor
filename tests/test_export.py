"""Headless end-to-end check: proxies + export with every preset.

Usage: python3 tests/test_export.py <folder with horiz.mkv vert.mp4 music.mp3> [out_dir]
"""

import json
import os
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from simplecut import export, media, fonts  # noqa: E402


def ffprobe(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json",
                        "-show_streams", "-show_format", path],
                       capture_output=True, text=True, encoding="utf-8")
    return json.loads(r.stdout)


def volume_db(path, stream):
    r = subprocess.run(["ffmpeg", "-v", "info", "-i", path, "-map", f"0:a:{stream}",
                        "-af", "volumedetect", "-f", "null", "-"],
                       capture_output=True, text=True, encoding="utf-8")
    for line in r.stderr.splitlines():
        if "mean_volume" in line:
            return float(line.split(":")[1].split()[0])
    return None


def moov_first(path):
    with open(path, "rb") as f:
        head = f.read(4096)
    return 0 <= head.find(b"moov") < (head.find(b"mdat") if b"mdat" in head else 1 << 30)


def main(folder):
    store = media.MediaStore()
    H = store.import_file(os.path.join(folder, "horiz.mkv"))
    V = store.import_file(os.path.join(folder, "vert.mp4"))
    M = store.import_file(os.path.join(folder, "music.mp3"))
    for m in (H, V, M):
        t0 = time.time()
        while store.get(m["id"])["proxy"] not in ("ready", "error"):
            time.sleep(0.2)
        s = store.get(m["id"])
        assert s["proxy"] == "ready", s.get("error")
        print(f"proxy {m['name']}: {time.time() - t0:.1f}s, audio tracks={len(m['audio'])}")
    assert len(H["audio"]) == 2 and H["audio"][0]["title"] == "Micrófono"

    project = {
        "canvas": {"w": 1080, "h": 1920}, "fps": 30,
        "media": {m["id"]: m for m in (H, V, M)},
        "main": [
            {"id": "c1", "mediaId": H["id"], "in": 1, "out": 5, "fit": "blur",
             "vFadeIn": 0.5, "vFadeOut": 0.5, "aFadeIn": 0.5, "aFadeOut": 0.5,
             "audio": [{"volume": 1, "muted": False}, {"volume": 0.5, "muted": False}]},
            {"id": "c2", "mediaId": V["id"], "in": 0, "out": 3, "fit": "contain",
             "audio": [{"volume": 1.5}]},
            {"id": "c3", "mediaId": H["id"], "in": 8, "out": 10, "fit": "cover",
             "audio": [{"volume": 1, "muted": True}, {"volume": 1}]},
        ],
        "audio": [{"id": "m1", "mediaId": M["id"], "stream": 0, "start": 2,
                   "in": 0, "out": 9, "volume": 0.3, "aFadeIn": 1, "aFadeOut": 2}],
        "texts": [{"id": "t1", "text": "Hola: 100% \"prueba\"\n'línea 2', [ok]",
                   "start": 0.5, "dur": 4, "x": 0.5, "y": 0.8, "size": 0.05,
                   "color": "#ffcc00", "font": "montserrat", "outline": True,
                   "box": True, "fadeIn": 0.3, "fadeOut": 0.3}],
    }
    encs = export.probe_encoders()
    print("encoders:", encs)
    font_map = {f["id"]: f["path"] for f in fonts.available_fonts()}
    total = export.project_duration(project)
    assert abs(total - 11) < 0.01, total  # 4+3+2 main, music ends at 11

    out_dir = sys.argv[2] if len(sys.argv) > 2 else tempfile.mkdtemp(prefix="simplecut-test-")
    cases = [("whatsapp", False, None), ("whatsapp_size", False, 1),
             ("draft", True, None)]
    for preset, separate, mb in cases:
        out = os.path.join(out_dir, f"{preset}.mp4")
        args, dur, info = export.build_command(project, preset, encs, out, out_dir,
                                               font_map, target_mb=mb,
                                               separate_audio=separate)
        t0 = time.time()
        r = subprocess.run(args, capture_output=True, text=True)
        if r.returncode != 0:
            print(" ".join(args))
            print(r.stderr[-3000:])
            raise SystemExit(f"export {preset} failed")
        p = ffprobe(out)
        v = [s for s in p["streams"] if s["codec_type"] == "video"][0]
        a = [s for s in p["streams"] if s["codec_type"] == "audio"]
        size_mb = os.path.getsize(out) / 1048576
        d = float(p["format"]["duration"])
        print(f"{preset}: {time.time() - t0:.1f}s {v['codec_name']} {v['width']}x{v['height']} "
              f"{v['pix_fmt']} {v['r_frame_rate']} audio={len(a)}x{a[0]['codec_name']} "
              f"dur={d:.2f} size={size_mb:.2f}MB moov_first={moov_first(out)} "
              f"vols={[volume_db(out, i) for i in range(len(a))]}")
        assert v["codec_name"] == "h264" and v["pix_fmt"] == "yuv420p"
        assert all(s["codec_name"] == "aac" for s in a)
        assert abs(d - 11) < 0.15, d
        assert moov_first(out)
        expected = {"whatsapp": (720, 1280), "whatsapp_size": (480, 854),
                    "draft": (480, 854)}[preset]
        assert (v["width"], v["height"]) == expected, (v["width"], v["height"])
        if separate:
            assert len(a) == 2, len(a)
        if mb:
            assert size_mb <= mb * 1.05, size_mb
    print("OK ->", out_dir)


if __name__ == "__main__":
    main(sys.argv[1])
