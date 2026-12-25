"""Fail if a libmpv build lacks an option VizorPlay's player needs, before it is packaged.

    python check_options.py LIBMPV_FILE

The options are read from PLAYER_OPTIONS in src-tauri/src/player.rs, plus vo and hwdec, and each
is set on a new libmpv instance, which must then start. A missing option would otherwise stop the
player from starting in the app, where the user only sees the slower built-in player.
"""

from __future__ import annotations

import ctypes
import re
import sys
from pathlib import Path

PLAYER = Path(__file__).resolve().parents[2] / "src-tauri" / "src" / "player.rs"
# vo and hwdec depend on the system; these values exist in every build with video output.
ALWAYS = [("vo", "null"), ("hwdec", "no")]


def player_options(source: str) -> list[tuple[str, str]]:
    block = re.search(r"const PLAYER_OPTIONS: \[\(&str, &str\); (\d+)\] = \[(.*?)\n\];", source, re.S)
    if not block:
        raise ValueError("PLAYER_OPTIONS was not found in player.rs")
    options = re.findall(r'^\s*\("([a-z0-9-]+)", "([^"]*)"\),', block.group(2), re.M)
    if len(options) != int(block.group(1)):
        raise ValueError(f"PLAYER_OPTIONS lists {block.group(1)} options but {len(options)} were read")
    return options


def problems(lib: Path, options: list[tuple[str, str]]) -> list[str]:
    mpv = ctypes.CDLL(str(lib))
    mpv.mpv_create.restype = ctypes.c_void_p
    mpv.mpv_set_option_string.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p]
    mpv.mpv_initialize.argtypes = [ctypes.c_void_p]
    mpv.mpv_terminate_destroy.argtypes = [ctypes.c_void_p]
    mpv.mpv_error_string.restype = ctypes.c_char_p
    ctx = mpv.mpv_create()
    if not ctx:
        return ["mpv_create failed"]
    found = []
    try:
        for key, value in ALWAYS + options:
            rc = mpv.mpv_set_option_string(ctx, key.encode(), value.encode())
            if rc < 0:
                found.append(f"{key}={value}: {mpv.mpv_error_string(rc).decode()}")
        rc = mpv.mpv_initialize(ctx)
        if rc < 0:
            found.append(f"libmpv did not start: {mpv.mpv_error_string(rc).decode()}")
    finally:
        mpv.mpv_terminate_destroy(ctx)
    return found


def main(argv: list[str]) -> int:
    options = player_options(PLAYER.read_text(encoding="utf-8"))
    found = problems(Path(argv[1]).resolve(), options)
    for problem in found:
        print(f"MISSING: {problem}", file=sys.stderr)
    if found:
        return 1
    print(f"check_options: libmpv takes all {len(options) + len(ALWAYS)} options VizorPlay sets")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
