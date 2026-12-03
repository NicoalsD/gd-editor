"""Draw the SimpleCut icon (the 2x2 logo tiles on a dark rounded square)
and write assets/simplecut.ico (Windows shortcut) and web/favicon.png.

Stdlib only: shapes are rasterised with 4x4 supersampling and encoded as
PNG with zlib. Run:  py -3 tools/make_icon.py
"""

import colorsys
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HUE = 265  # same starting hue as the UI's --hue


def hsl(h, s, l):
    r, g, b = colorsys.hls_to_rgb((h % 360) / 360, l / 100, s / 100)
    return round(r * 255), round(g * 255), round(b * 255)


BG = (17, 17, 19)
TILES = [hsl(HUE, 90, 76), hsl(HUE + 45, 90, 76), hsl(HUE + 100, 85, 76), hsl(HUE + 200, 90, 66)]


def inside_round_rect(x, y, x0, y0, x1, y1, r):
    if not (x0 <= x <= x1 and y0 <= y <= y1):
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def render(size):
    """RGBA bytes for one icon size, in unit coordinates scaled to `size`."""
    ss = 4
    bg_r = 0.22
    pad, gap, tile_r = 0.2, 0.06, 0.07
    cell = (1 - 2 * pad - gap) / 2
    tiles = []
    for i, col in enumerate(TILES):
        tx = pad + (i % 2) * (cell + gap)
        ty = pad + (i // 2) * (cell + gap)
        tiles.append((tx, ty, tx + cell, ty + cell, col))
    out = bytearray()
    for py in range(size):
        out.append(0)  # PNG filter byte: none
        for px in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    x = (px + (sx + 0.5) / ss) / size
                    y = (py + (sy + 0.5) / ss) / size
                    if not inside_round_rect(x, y, 0, 0, 1, 1, bg_r):
                        continue
                    col = BG
                    for x0, y0, x1, y1, c in tiles:
                        if inside_round_rect(x, y, x0, y0, x1, y1, tile_r):
                            col = c
                            break
                    acc[0] += col[0]
                    acc[1] += col[1]
                    acc[2] += col[2]
                    acc[3] += 255
            n = ss * ss
            a = acc[3] / n
            if a:
                cov = acc[3] / 255
                out += bytes([round(acc[0] / cov), round(acc[1] / cov), round(acc[2] / cov), round(a)])
            else:
                out += b"\0\0\0\0"
    return bytes(out)


def png(size):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(render(size), 9)) + chunk(b"IEND", b""))


def ico(sizes):
    images = [png(s) for s in sizes]
    head = struct.pack("<HHH", 0, 1, len(sizes))
    offset = len(head) + 16 * len(sizes)
    entries, data = b"", b""
    for s, img in zip(sizes, images):
        entries += struct.pack("<BBBBHHII", s % 256, s % 256, 0, 0, 1, 32, len(img), offset + len(data))
        data += img
    return head + entries + data


def main():
    os.makedirs(os.path.join(ROOT, "assets"), exist_ok=True)
    with open(os.path.join(ROOT, "assets", "simplecut.ico"), "wb") as f:
        f.write(ico([16, 24, 32, 48, 64, 256]))
    with open(os.path.join(ROOT, "simplecut", "web", "favicon.png"), "wb") as f:
        f.write(png(64))
    print("wrote assets/simplecut.ico and simplecut/web/favicon.png")


if __name__ == "__main__":
    main()
