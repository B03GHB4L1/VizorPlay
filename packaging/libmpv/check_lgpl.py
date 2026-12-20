"""Fail if a libmpv build is not LGPL, so a GPL build can never reach a release.

    python check_lgpl.py LIBMPV_FILE

    python check_lgpl.py --ffmpeg-config FFMPEG_SRC/config.h

- mpv: libmpv's own "mpv-configuration" (the options it was built with) must include
  -Dgpl=false.
- FFmpeg, in the built library: each FFmpeg library can record its licence as text
  ("libavcodec license: LGPL version 2.1 or later"). Every library file next to LIBMPV_FILE,
  and LIBMPV_FILE itself, is read for those strings, and any that is not LGPL fails. The text
  can be optimised away, so it is not required.
- FFmpeg, at build time (--ffmpeg-config): FFmpeg's generated config.h must have CONFIG_GPL,
  CONFIG_GPLV3, CONFIG_NONFREE and CONFIG_VERSION3 all 0.
"""

from __future__ import annotations

import ctypes
import re
import sys
from pathlib import Path

LICENCE = re.compile(rb"lib(av[a-z]+|sw[a-z]+|postproc) license: ([A-Za-z ]+version [0-9.]+(?: or later)?)")


def ffmpeg_licences(files: list[Path]) -> dict[str, set[str]]:
    """Library name -> licence texts found in the given files."""
    found: dict[str, set[str]] = {}
    for f in files:
        for m in LICENCE.finditer(f.read_bytes()):
            found.setdefault(m.group(1).decode(), set()).add(m.group(2).decode())
    return found


def ffmpeg_problems(found: dict[str, set[str]]) -> list[str]:
    bad = []
    for lib, texts in sorted(found.items()):
        for t in sorted(texts):
            if not t.startswith("LGPL"):
                bad.append(f"lib{lib}: {t}")
    return bad


FFMPEG_FLAGS = ("CONFIG_GPL", "CONFIG_GPLV3", "CONFIG_NONFREE", "CONFIG_VERSION3")


def ffmpeg_config_problems(config_h: str) -> list[str]:
    """FFmpeg's config.h: every licence switch must be present and 0."""
    bad = []
    for flag in FFMPEG_FLAGS:
        m = re.search(rf"^#define {flag} (\d+)$", config_h, re.MULTILINE)
        if not m:
            bad.append(f"{flag} missing from config.h")
        elif m.group(1) != "0":
            bad.append(f"{flag} is {m.group(1)}")
    return bad


def mpv_options(lib: Path) -> list[str]:
    mpv = ctypes.CDLL(str(lib))
    mpv.mpv_create.restype = ctypes.c_void_p
    mpv.mpv_get_property_string.restype = ctypes.c_void_p
    mpv.mpv_get_property_string.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
    mpv.mpv_free.argtypes = [ctypes.c_void_p]
    mpv.mpv_terminate_destroy.argtypes = [ctypes.c_void_p]
    ctx = mpv.mpv_create()
    if not ctx:
        raise RuntimeError("mpv_create failed")
    mpv.mpv_initialize.argtypes = [ctypes.c_void_p]
    try:
        if mpv.mpv_initialize(ctx) < 0:
            raise RuntimeError("mpv_initialize failed")
        p = mpv.mpv_get_property_string(ctx, b"mpv-configuration")
        if not p:
            raise RuntimeError("libmpv did not report mpv-configuration")
        text = ctypes.string_at(p).decode()
        mpv.mpv_free(p)
    finally:
        mpv.mpv_terminate_destroy(ctx)
    return text.split()


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[1] == "--ffmpeg-config":
        problems = ffmpeg_config_problems(Path(argv[2]).read_text(encoding="utf-8", errors="replace"))
        for p in problems:
            print(f"NOT LGPL: FFmpeg {p}", file=sys.stderr)
        if not problems:
            print("check_lgpl: FFmpeg configured without GPL, version 3 or non-free parts")
        return 1 if problems else 0
    lib = Path(argv[1]).resolve()
    files = sorted({lib, *(p for p in lib.parent.iterdir() if p.suffix in (".dll", ".dylib", ".so"))})
    found = ffmpeg_licences(files)
    problems = [f"FFmpeg {p}" for p in ffmpeg_problems(found)]
    options = mpv_options(lib)
    if "-Dgpl=false" not in options:
        problems.append("mpv was not built with -Dgpl=false")
    for name, texts in sorted(found.items()):
        print(f"lib{name}: {', '.join(sorted(texts))}")
    print(f"mpv options: {' '.join(o for o in options if not o.startswith(('-Dprefix=', '-Dlibdir=')))}")
    if problems:
        for p in problems:
            print(f"NOT LGPL: {p}", file=sys.stderr)
        return 1
    print("check_lgpl: LGPL build")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
