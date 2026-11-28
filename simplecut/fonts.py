"""Fonts available for text overlays (same file used in preview and export)."""

import os
import subprocess

WIN = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")
WIN_USER = os.path.join(os.environ.get("LOCALAPPDATA", ""), "Microsoft", "Windows", "Fonts")

CANDIDATES = [
    ("montserrat", "Montserrat", [os.path.join(WIN_USER, "Montserrat-ExtraBold.ttf"),
                                  os.path.join(WIN, "Montserrat-ExtraBold.ttf"),
                                  "/usr/share/fonts/julietaula-montserrat-fonts/Montserrat-ExtraBold.otf",
                                  "/usr/share/fonts/julietaula-montserrat-fonts/Montserrat-Bold.otf"]),
    ("black", "Arial Black", [os.path.join(WIN, "ariblk.ttf")]),
    ("segoe", "Segoe UI Black", [os.path.join(WIN, "seguibl.ttf"), os.path.join(WIN, "segoeuib.ttf")]),
    ("impact", "Impact", [os.path.join(WIN, "impact.ttf")]),
    ("bahn", "Bahnschrift", [os.path.join(WIN, "bahnschrift.ttf")]),
    ("sans", "Sans Bold", [os.path.join(WIN, "arialbd.ttf"),
                           "/usr/share/fonts/liberation-sans-fonts/LiberationSans-Bold.ttf",
                           "/usr/share/fonts/urw-base35/NimbusSans-Bold.otf"]),
    ("redhat", "Red Hat", ["/usr/share/fonts/redhat/RedHatDisplay-Bold.otf",
                           "/usr/share/fonts/redhat/RedHatText-Bold.otf"]),
    ("comfortaa", "Comfortaa", ["/usr/share/fonts/aajohan-comfortaa-fonts/Comfortaa-Bold.otf",
                                "/usr/share/fonts/aajohan-comfortaa-fonts/Comfortaa-SemiBold.otf"]),
    ("serif", "Serif Bold", [os.path.join(WIN, "georgiab.ttf"),
                             "/usr/share/fonts/liberation-serif-fonts/LiberationSerif-Bold.ttf"]),
]


def available_fonts():
    out = []
    for fid, name, paths in CANDIDATES:
        for p in paths:
            if os.path.exists(p):
                out.append({"id": fid, "name": name, "path": p})
                break
    if not out:
        try:
            p = subprocess.run(["fc-match", "-f", "%{file}", "sans:bold"],
                               capture_output=True, text=True).stdout.strip()
            if p:
                out.append({"id": "sans", "name": "Sans", "path": p})
        except Exception:
            pass
    return out
